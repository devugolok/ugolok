import { signal } from "@preact/signals";
import { db } from "../../core/store/database.js";
import { decode as nip19Decode } from "nostr-tools/nip19";
import { parseContactListEvent, parseMuteListEvent, muteListHasPublicItems } from "../../domain/contacts/contacts.js";
import { CONTACT_DECISIONS_KIND, CONTACT_DECISIONS_D } from "../../domain/contacts/decisions.js";
import { oneShotRequest } from "../../core/transport/deadline.js";
import { mergeEvents } from "../../core/sync/g-set.js";
import { buildGroupEvent, addMember, removeMember, renameGroup } from "../../domain/contacts/groups.js";
import { foldGroup, buildAddressableDeletionEvent } from "../../domain/events/handlers.js";
import { createContactRuntime } from "../../domain/contacts/contact-runtime.js";
import { pickLatest, isNewerVersion } from "../../core/sync/lww.js";
import { safePictureUrl } from "../../domain/media/url-guard.js";
import { revokeIfNoLongerVisible, grantIfNewlyVisible } from "../../domain/content/channel-visibility.js";
import { fromEncryptedRow, toEncryptedRow } from "../../core/store/encrypted-table.js";
import { CONTACT_PROFILES_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";
import { notePeerActivity } from "../../domain/messaging/peer-presence.js";
import { loadUiSettings } from "../../domain/settings/ui-settings.js";
import { notifyAndLog } from "../../domain/notifications/journal.js";
import { navigateFromNotification } from "./notification-nav.js";
import { t } from "./i18n.js";
import { pushToast } from "./toasts.js";
import { recordContactDiag, contactDiagnosticsLines } from "../../domain/contacts/contact-diagnostics.js";
import { listJournalEntries } from "../../domain/notifications/journal.js";
import { isClean } from "../../domain/discovery/wordfilter.js";
import stopwords from "../../domain/discovery/stopwords.json" with { type: "json" };
import { listHiddenDiscoveryPubkeys } from "../../domain/discovery/reports.js";

// Этап 49 — contacts/blockedContacts остаются pubkey[] (форма, на которую уже
// завязан остальной UI — discovery.jsx/settings.jsx/call.js), outgoingRequests/
// incomingRequests/rejectedByMe — полные peerState[] (нужны greeting/sentAt/
// resolvedAt для отображения, разделы новые или изменившие форму данных).
export const contacts = signal([]);
export const blockedContacts = signal([]);
export const outgoingRequests = signal([]); // [{peerPubkey, name:"OUTGOING_PENDING", sentAt, resolvedAt}]
export const incomingRequests = signal([]); // [{peerPubkey, name:"INCOMING_PENDING", greeting, resolvedAt}] — было contactRequests
export const rejectedByMe = signal([]); // [{peerPubkey, name:"REJECTED_BY_ME", resolvedAt}] — НОВЫЙ раздел (CONTACTS-FSM.md)
export const groups = signal([]);
export const profiles = signal({}); // pubkey -> { name?, about?, picture? } | null (запрошен, но не найден)

let runtime = null;
let outgoingPeersListener = null;

export function setOutgoingPeersListener(listener) {
	outgoingPeersListener = listener;
}

function recomputeContactSignals() {
	if (!runtime) return;
	contacts.value = runtime.listPeersByState("CONTACT").map((s) => s.peerPubkey);
	blockedContacts.value = runtime.listPeersByState("BLOCKED").map((s) => s.peerPubkey);
	outgoingRequests.value = runtime.listPeersByState("OUTGOING_PENDING");
	incomingRequests.value = runtime.listPeersByState("INCOMING_PENDING");
	rejectedByMe.value = runtime.listPeersByState("REJECTED_BY_ME");
	outgoingPeersListener?.(outgoingRequests.value.map((s) => s.peerPubkey));
}

function requireRuntime() {
	if (!runtime) throw new Error("contact-runtime не настроен — вызовите configureContactRuntime() после ensureConnected()");
	return runtime;
}

let ownerPubkeyRef = null;
let dbKeyRef = null;
// Только для синхронизации имён бесед с вебхуком (Н1): PUT на мост подписывается ключом.
let privKeyRef = null;

function usernameFor(pubkeyHex) {
	const name = profiles.value[pubkeyHex]?.name?.trim();
	return name || `${pubkeyHex.slice(0, 8)}…`;
}

// LOG_JOURNAL -> notifyAndLog() (этап 50 — реальная персистентная запись в
// journalEntries появилась здесь, раньше был no-op-заглушка на будущее).
// "newRequest"/"accepted" — существующие настраиваемые категории (settings.jsx);
// "rejected"/"crossed" — новые по смыслу (раньше отказ вообще не сигнализировался
// отправителю), сознательно повешены на тот же тумблер "accepted" — оба это
// "моя исходящая заявка решилась", отдельный тумблер не заводим ради двух редких
// случаев. Best-effort (тот же принцип, что notifyIncomingCall, call.js этап 48).
// Этап 64 — titleKey берётся из entry.category напрямую (уже однозначно
// определяет один из 4 вариантов, contact-fsm.js), а не из entry.message
// (тот остаётся как есть, "message" — часть форм-контракта FSM, свой тест —
// не трогаем ради этого этапа, см. tests/contact-fsm.test.js).
const CONTACT_TITLE_KEY = {
	newRequest: "journal.contactNewRequestTitle",
	accepted: "journal.contactAcceptedTitle",
	rejected: "journal.contactRejectedTitle",
	crossed: "journal.contactCrossedTitle",
};

async function notifyContactJournalEntry(entry) {
	try {
		const settings = await loadUiSettings(ownerPubkeyRef, dbKeyRef);
		const titleKey = CONTACT_TITLE_KEY[entry.category];
		const titleParams = { username: usernameFor(entry.peer) };
		const subcategory = entry.category === "newRequest" ? "newRequests" : "accepted";
		const navTarget = { screen: "contacts" };
		await notifyAndLog(ownerPubkeyRef, dbKeyRef, settings, "contacts", subcategory, {
			title: t(titleKey, titleParams),
			body: "",
			titleKey,
			titleParams,
			navTarget,
			onClick: () => navigateFromNotification(navTarget),
			occurredAt: entry.createdAt * 1000,
		});
	} catch {
		// нет настроек/сети — состояние уже применено (peerState/EMIT), уведомление необязательно
	}
}

// Вызывается ОДИН раз из transport.js's connect() (тот же принцип, что
// configureCallRuntime, этап 48) — publish уже готов на этот момент. load()
// внутри себя мигрирует legacy-таблицы (contacts/blockedContacts/contactRequests)
// и читает contactRelationships — см. contact-runtime.js.
export async function configureContactRuntime({ ownerPubkey, privKey, dbKey, publish }) {
	stopDecisionsRetry();
	ownerPubkeyRef = ownerPubkey;
	dbKeyRef = dbKey;
	privKeyRef = privKey;
	runtime = createContactRuntime({
		ownerPubkey,
		privKey,
		dbKey,
		publish,
		// Входящие заявки/ответы ждут документ решений (syncContactDecisionsFromRelay).
		holdUntilDecisions: true,
		onStateChange: () => recomputeContactSignals(),
		onJournal: (entry) => {
			notifyContactJournalEntry(entry);
		},
		// Согласие/заявка/список ушли в очередь, а не собеседнику: раньше пользователь видел
		// «готово» и не знал, что связи не было.
		onOutbox: ({ peer, event, items }) => {
			recordContactDiag("outbox", peer, `${event}: ${items.map((i) => `${i.command} (${i.reason})`).join(", ")}`);
			pushToast({ title: t("contacts.queuedOfflineTitle"), body: t("contacts.queuedOfflineBody") });
		},
	});
	await runtime.load();
	recomputeContactSignals();
}

// kind 10000 → набор pubkey. Закрытая часть расшифровывается своим ключом;
// не расшифровалась — список не применяем (иначе все блокировки «снялись бы»).
function muteListPubkeys(event) {
	try {
		return new Set(parseMuteListEvent(event, privKeyRef));
	} catch (e) {
		recordContactDiag("mute", null, `kind 10000 не прочитан: ${String(e?.message ?? e)}`);
		return null;
	}
}

async function ownEvents(ownerPubkey, kind) {
	return db.table("events").where("[pubkey+kind]").equals([ownerPubkey, kind]).toArray();
}

// --- Документ решений (kind 30078, d=ugolok/contact-decisions) ---
// Загружается при входе прямым запросом к реле (EOSE), до этого входящие заявки
// держатся в runtime. Таймаут — повтор с паузой 5→60 с; пока не загрузили, заявки
// продолжают ждать (лучше позже, чем воскресить отклонённую).
const DECISIONS_TIMEOUT_MS = 8000;
const DECISIONS_RETRY_MIN_MS = 5000;
const DECISIONS_RETRY_MAX_MS = 60000;
let decisionsRetryTimer = null;
let decisionsSyncGeneration = 0;

function stopDecisionsRetry() {
	decisionsSyncGeneration++;
	if (decisionsRetryTimer) clearTimeout(decisionsRetryTimer);
	decisionsRetryTimer = null;
}

export function stopContactDecisionsSync() {
	stopDecisionsRetry();
}

// Возвращает true, если документ загружен (или подтверждено, что его нет).
export async function syncContactDecisionsFromRelay(connection, ownerPubkey, { verifyBatch, timeoutMs = DECISIONS_TIMEOUT_MS, retryDelayMs = DECISIONS_RETRY_MIN_MS } = {}) {
	if (!runtime) return false;
	const rt = runtime;
	const generation = decisionsSyncGeneration;
	// Сначала своя локальная копия (быстро и без сети), затем реле.
	await applyLocalContactDecisions(ownerPubkey);
	let remote;
	try {
		remote = await oneShotRequest(
			connection,
			[
				{ authors: [ownerPubkey], kinds: [CONTACT_DECISIONS_KIND], "#d": [CONTACT_DECISIONS_D] },
				{ authors: [ownerPubkey], kinds: [10000] },
			],
			{ timeoutMs, verifyBatch },
		);
	} catch (e) {
		if (generation !== decisionsSyncGeneration || rt !== runtime) return false;
		recordContactDiag("decisions", null, `загрузка с реле не удалась: ${String(e?.message ?? e)}`);
		const next = Math.min(retryDelayMs * 2, DECISIONS_RETRY_MAX_MS);
		decisionsRetryTimer = setTimeout(() => {
			decisionsRetryTimer = null;
			if (generation !== decisionsSyncGeneration || rt !== runtime) return;
			syncContactDecisionsFromRelay(connection, ownerPubkey, { verifyBatch, timeoutMs, retryDelayMs: next }).catch(() => {});
		}, retryDelayMs);
		if (typeof decisionsRetryTimer?.unref === "function") decisionsRetryTimer.unref();
		return false;
	}
	if (generation !== decisionsSyncGeneration || rt !== runtime) return false;
	const own = (remote ?? []).filter((event) => event?.pubkey === ownerPubkey);
	try {
		await mergeEvents(own);
	} catch {
		// локальная копия необязательна
	}
	const mutes = own.filter((event) => event.kind === 10000);
	for (const event of mutes) await applyMuteListEvent(event);
	await rt.applyDecisionEvents(own.filter((event) => event.kind === CONTACT_DECISIONS_KIND));
	await rt.markDecisionsSynced();
	await migratePublicMuteList(ownerPubkey);
	recomputeContactSignals();
	return true;
}

async function applyLocalContactDecisions(ownerPubkey) {
	if (!runtime) return 0;
	const events = await ownEvents(ownerPubkey, CONTACT_DECISIONS_KIND);
	if (events.length === 0) return 0;
	return runtime.applyDecisionEvents(events);
}

// Живая подписка (routes/profiles.js): документ с другого устройства.
export async function applyContactDecisionsEvent(event) {
	if (!runtime) return 0;
	const changed = await runtime.applyDecisionEvents([event]);
	if (changed > 0) recomputeContactSignals();
	return changed;
}

// Блокировки раньше лежали в kind 10000 открытыми p-тегами. Если последний свой
// список ещё открытый — переиздаём его закрытым (NIP-51, NIP-44 себе) тем же
// набором. Только после загрузки с реле: набор BLOCKED уже полный.
async function migratePublicMuteList(ownerPubkey) {
	if (!runtime) return false;
	const events = await ownEvents(ownerPubkey, 10000);
	if (events.length === 0) return false;
	const latest = pickLatest(events);
	if (!muteListHasPublicItems(latest)) return false;
	try {
		await runtime.republishMuteList();
		recordContactDiag("mute", null, "открытый kind 10000 переиздан закрытым");
		return true;
	} catch {
		return false;
	}
}

// transport.js's giftWrapSubscriber маршрутизирует сюда входящие contact-request
// rumor'ы (kind 3001/3004/3005/3006) вместо прямой обработки в самом transport.js.
export async function handleIncomingContactRumor(rumor) {
	if (!runtime) return;
	await runtime.handleIncomingRumor(rumor);
}

// Реконсиляция kind-3/kind-10000 (замена foldContactList/foldMuteList — этап 49
// §1.6, CONTACTS-FSM.md) — вызывается из transport.js на тех же точках, что
// раньше rebuildContactsAndGroups: подключение и каждый onEvent инкрементального
// sync. pickLatest — та же LWW-семантика, что и раньше (см. lww.js).
export async function reconcileContactsFromEventLog(ownerPubkey) {
	if (!runtime) return;
	const contactEvents = await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, 3]).toArray();
	if (contactEvents.length > 0) {
		const winner = pickLatest(contactEvents);
		await runtime.reconcileContactList(new Set(parseContactListEvent(winner)), winner.created_at);
	}
	const muteEvents = await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, 10000]).toArray();
	if (muteEvents.length > 0) {
		const winner = pickLatest(muteEvents);
		const set = muteListPubkeys(winner);
		if (set) await runtime.reconcileMuteList(set, winner.created_at);
	}
	await applyLocalContactDecisions(ownerPubkey);
}

// Этап 74 — найдено живой проверкой (не домысел, не часть исходного ТЗ):
// PUBLISH_REQUEST/PUBLISH_ACCEPT/PUBLISH_REJECT/PUBLISH_CANCEL (contact-runtime.js)
// заворачивают rumor ТОЛЬКО на pubkey собеседника, никогда на свой — сиблинг-
// устройство владельца НЕ УЗНАЁТ о собственной отправленной/принятой заявке
// вплоть до следующего connect() (когда reconcileContactsFromEventLog выше
// подтягивает kind:3/10000 из bootstrap-бэклога). Эти две функции — тестируемое
// ядро живой подписки (transport.js's refreshLiveContactListSubscription):
// применяют ОДНО входящее kind:3/10000 событие через уже существующий,
// протестированный reconcileList (contact-fsm.js) — та же LWW-семантика, что
// reconcileContactsFromEventLog, не вторая реализация. Полный self-sync
// PENDING-состояний (OUTGOING_PENDING/INCOMING_PENDING на сиблинге ДО
// разрешения) — отдельная, более крупная задача, не в этом фиксе (см. DESIGN.md).
export async function applyContactListEvent(event) {
	if (!runtime) return;
	await runtime.reconcileContactList(new Set(parseContactListEvent(event)), event.created_at);
}

export async function applyPeerContactListEvent(event) {
	if (!runtime) return false;
	return runtime.notePeerContactList(event);
}

export async function applyMuteListEvent(event) {
	if (!runtime) return;
	const set = muteListPubkeys(event);
	if (set) await runtime.reconcileMuteList(set, event.created_at);
}

// Строки «Диагностики» про контакты (без приветствий и ключей) — для «Скопировать отчёт».
export async function collectContactDiagnosticsLines(ownerPubkey, dbKey) {
	// currentUser хранит ключ в id. Пустой или нестроковый ключ роняет запрос
	// IndexedDB («parameter is not a valid key») и роняет весь раздел.
	if (typeof ownerPubkey !== "string" || ownerPubkey.length === 0) {
		return ["# контакты", "нет ключа владельца, раздел не собран"];
	}
	try {
		const events = [
			...(await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, 3]).toArray()),
			...(await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, 10000]).toArray()),
			...(await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, CONTACT_DECISIONS_KIND]).toArray()),
		];
		const decisionsState = runtime?.decisionsSnapshot?.();
		const journal = await listJournalEntries(ownerPubkey, dbKey);
		const lines = contactDiagnosticsLines({ relationships: runtime ? runtime.snapshot() : [], listEvents: events, journal });
		if (decisionsState) lines.push(`решения: загружены=${decisionsState.ready ? "да" : "нет"} записей=${decisionsState.entries} ждут=${decisionsState.held}`);
		return lines;
	} catch (e) {
		return ["# контакты", `не удалось собрать: ${String(e?.message ?? e)}`];
	}
}

export function decodePubkeyInput(input) {
	const trimmed = input.trim();
	if (/^[0-9a-f]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
	const decoded = nip19Decode(trimmed);
	if (decoded.type !== "npub") {
		throw new Error("не похоже на npub или hex-ключ: " + decoded.type);
	}
	return decoded.data;
}

// Обратная совместимость с существующими вызывающими (discovery.jsx/settings.jsx
// зовут refreshContacts()/refreshAll() ПОСЛЕ ensureConnected() — к этому моменту
// runtime уже сконфигурирован внутри connect(), поэтому это просто пересчёт
// сигналов из уже загруженной Map, без обращения к Dexie).
export async function refreshContacts() {
	recomputeContactSignals();
}

export async function refreshAll() {
	recomputeContactSignals();
}

// --- Единая точка отправки заявки (этап 49 — полная унификация: раньше
// "Добавить контакт" (эта форма) и "Обзор" (discovery.js) были ДВУМЯ разными
// путями с разными побочными эффектами — источник обеих багов пользователя
// (дублирование, заявки не синхронизировались). greeting="" для потока "Обзор".
export async function sendContactRequestAction(peerPubkeyOrNpub, greeting = "") {
	const peer = decodePubkeyInput(peerPubkeyOrNpub);
	await requireRuntime().sendRequest(peer, greeting);
}

export async function acceptContactRequestAction(peer) {
	return requireRuntime().accept(peer);
}

export async function rejectContactRequestAction(peer) {
	await requireRuntime().reject(peer);
}

export async function cancelContactRequestAction(peer) {
	await requireRuntime().cancel(peer);
}

export async function blockContactAction(peerPubkeyOrNpub) {
	const peer = decodePubkeyInput(peerPubkeyOrNpub);
	await requireRuntime().block(peer);
}

export async function unblockContactAction(peerPubkeyOrNpub) {
	const peer = decodePubkeyInput(peerPubkeyOrNpub);
	await requireRuntime().unblock(peer);
}

export async function removeContactAction(peerPubkeyOrNpub) {
	const peer = decodePubkeyInput(peerPubkeyOrNpub);
	await requireRuntime().removeContact(peer);
}

// Этап 74 — Часть B, T5.1/T5.2 (CONTRACTS.md/DESIGN.md "Этап 74", P-1/P-2):
// единая точка применения входящих версий профиля — вызывается ИЗ
// ensureProfilesFetched/refreshProfiles ниже И из transport.js's
// refreshLiveProfileSubscription (контактная ветка, T6.2) — оба пути через
// один и тот же LWW-гейт (T7), не два разных сравнения. incoming===null —
// «relay EOSE без события»: если в сигнале уже объект — не трогать
// (снос strfry-db не должен затирать гидратированный кэш до npub).
// Ключа нет — сессионный null, чтобы не рефетчить каждый рендер.
// null НИКОГДА не персистится (T5.3). Персист — ТОЛЬКО для
// реальных контактов (contacts.value), не для произвольных pubkey (авторы
// постов канала и т.п. тоже проходят через ensureProfilesFetched).
export async function applyProfileUpdates(updates) {
	const next = { ...profiles.value };
	let changed = false;
	let nameChanged = false;
	for (const [pk, incoming] of updates) {
		if (incoming === null) {
			if (!(pk in next)) {
				next[pk] = null;
				changed = true;
			}
			continue;
		}
		if (isNewerVersion(incoming, next[pk])) {
			if ((incoming.name ?? "") !== (next[pk]?.name ?? "")) nameChanged = true;
			next[pk] = incoming;
			changed = true;
			// CHANNEL-V2 часть A4 — решение отменено: было "только contacts.value.includes(pk)",
			// авторы канала (не контакты) не переживали перезагрузку. Теперь персистится
			// любой полученный непустой профиль; watched отличает контакта (0, никогда не
			// чистится) от "просто увиденного" автора (1, чистит trimWatchedProfiles).
			if (ownerPubkeyRef && dbKeyRef) {
				const watched = contacts.value.includes(pk) ? 0 : 1;
				const seenAt = Math.floor(Date.now() / 1000);
				await db.table("contactProfiles").put(
					toEncryptedRow({ ownerPubkey: ownerPubkeyRef, contactPubkey: pk, ...incoming, watched, seenAt }, CONTACT_PROFILES_PLAINTEXT_FIELDS, dbKeyRef),
				);
				if (typeof incoming.createdAt === "number") {
					await notePeerActivity(ownerPubkeyRef, pk, incoming.createdAt);
				}
			}
		}
	}
	if (changed) profiles.value = next;
	if (nameChanged && ownerPubkeyRef && dbKeyRef && privKeyRef) notifyWebhookNames(ownerPubkeyRef, privKeyRef, dbKeyRef);
	return changed;
}

// Имя собеседника сменилось → вебхук с включёнными именами бесед обновится
// отложенным PUT (webhook.js сам проверяет флажок и сравнивает хэш).
// Динамический импорт — чтобы contacts.js не тянул мост и БД вебхука в тесты.
function notifyWebhookNames(ownerPubkey, privKey, dbKey) {
	import("../../domain/push/webhook.js")
		.then((m) => m.notifyWebhookNamesMayHaveChanged(ownerPubkey, privKey, dbKey))
		.catch(() => {});
}

// Этап 74 — Часть B, T5.2: гидратация ДО любых сетевых запросов (критерий
// приёмки TZ §4.4 — холодный старт офлайн показывает закэшированные
// профили, не инициалы). Вызывается первой строкой connect() (transport.js).
export async function hydrateProfilesFromCache(ownerPubkey, dbKey) {
	const rows = await db.table("contactProfiles").where("ownerPubkey").equals(ownerPubkey).toArray();
	if (rows.length === 0) return;
	const next = { ...profiles.value };
	for (const row of rows) {
		const decrypted = fromEncryptedRow(row, dbKey);
		next[decrypted.contactPubkey] = { name: decrypted.name, about: decrypted.about, picture: safePictureUrl(decrypted.picture), createdAt: decrypted.createdAt, id: decrypted.id };
	}
	profiles.value = next;
}

// F-CT-04 — запрос профиля контакта. fetchProfilesFn инъецируется (по образцу publish) —
// реально transport.fetchProfiles, тесты дают stub. Пропускает уже закэшированные pubkey
// (в т.ч. null — "запрошен, не найден", не повторяет запрос бесконечно на каждый рендер).
export async function ensureProfilesFetched(pubkeys, fetchProfilesFn) {
	const missing = pubkeys.filter((pk) => !(pk in profiles.value));
	if (missing.length === 0) return;
	const fetched = await fetchProfilesFn(missing);
	const updates = new Map(missing.map((pk) => [pk, fetched.get(pk) ?? null]));
	await applyProfileUpdates(updates);
}

// Найденный баг (пользователь, F-CT-04-довесок): ensureProfilesFetched пропускает уже
// закэшированные pubkey навсегда — обновление био/имени собеседником никогда не долетало
// до UI. refreshProfiles перезапрашивает тех, у кого профиль уже есть (или его ещё
// не спрашивали). Подтверждённое отсутствие kind 0 (успешный EOSE, события нет → null)
// не запрашивается: иначе каждый bump messagingActivity снова ходил на реле за
// профилем, которого нет. Сбой сети null не ставит — ключа в кэше нет, следующая
// попытка его возьмёт.
export async function refreshProfiles(pubkeys, fetchProfilesFn) {
	const need = pubkeys.filter((pk) => profiles.value[pk] !== null);
	if (need.length === 0) return;
	const fetched = await fetchProfilesFn(need);
	const updates = new Map(need.map((pk) => [pk, fetched.get(pk) ?? null]));
	await applyProfileUpdates(updates);
}

// Ключа ещё нет в кэше (не спрашивали или прошлый запрос упал) — можно
// повторить, но не чаще раза в минуту, иначе лента канала превращается в
// поток REQ. null (реле ответило «профиля нет») не повторяем вовсе: это не
// «не подтянулся», а подтверждённое отсутствие.
const PROFILE_RETRY_MS = 60_000;
const lastProfileAttempt = new Map();

export function resetProfileRetryState() {
	lastProfileAttempt.clear();
}

// force — «экран только что открыли»: остывание игнорируется, но уже
// известные профили всё равно не перезапрашиваются (их обновляет живая
// подписка, refreshLiveProfileSubscription).
export async function ensureProfilesFresh(pubkeys, fetchProfilesFn, { force = false } = {}) {
	const now = Date.now();
	const need = pubkeys.filter((pk) => {
		if (profiles.value[pk]) return false;
		// Подтверждённое отсутствие. force тоже не долбит реле: профиль не
		// появится от того, что экран открыли ещё раз.
		if (pk in profiles.value && profiles.value[pk] === null) return false;
		if (force) return true;
		return now - (lastProfileAttempt.get(pk) ?? 0) >= PROFILE_RETRY_MS;
	});
	if (need.length === 0) return;
	for (const pk of need) lastProfileAttempt.set(pk, now);
	await refreshProfiles(need, fetchProfilesFn);
}

// CHANNEL-V2 часть A3 — живая подписка kind:0 раньше знала только про
// контакты. Авторы канала контактами не являются — их обновлённый профиль не
// приезжал никогда. Ограничение сверху — на фильтр релея: authors
// неограниченной длины стрельнёт по лимитам strfry раньше, чем принесёт пользу.
const MAX_WATCHED_PROFILES = 256;
const watchedProfilePubkeys = new Set();

export function watchProfiles(pubkeys) {
	let added = false;
	for (const pk of pubkeys) {
		if (watchedProfilePubkeys.has(pk)) continue;
		watchedProfilePubkeys.add(pk);
		added = true;
	}
	while (watchedProfilePubkeys.size > MAX_WATCHED_PROFILES) {
		// Set сохраняет порядок вставки — выбывает самый давний.
		watchedProfilePubkeys.delete(watchedProfilePubkeys.values().next().value);
	}
	return added;
}

export function listWatchedProfiles() {
	return [...watchedProfilePubkeys];
}

// CHANNEL-V2 часть A4.4 — чистка "просто увиденных" авторов (watched:1),
// чтобы contactProfiles не росла неограниченно. watched:0 (контакты) не
// трогаются вовсе — фильтр по watched уже в самом where(), не после выборки.
export async function trimWatchedProfiles(ownerPubkey, keep = 500) {
	const rows = await db.table("contactProfiles").where({ ownerPubkey, watched: 1 }).toArray();
	rows.sort((a, b) => b.seenAt - a.seenAt);
	if (rows.length > keep) {
		const keysToDelete = rows.slice(keep).map((row) => [ownerPubkey, row.contactPubkey]);
		await db.table("contactProfiles").bulkDelete(keysToDelete);
	}
}

// --- Группы (не затронуто этапом 49 — отдельная структура, kind 30050) ---

export async function refreshGroups(ownerPubkey, dbKey) {
	const groupRowsRaw = await db.table("groups").where("owner").equals(ownerPubkey).toArray();
	const groupRows = groupRowsRaw.map((g) => fromEncryptedRow(g, dbKey));
	const result = [];
	for (const g of groupRows) {
		const members = await db.table("groupMembers").where("groupId").equals(g.id).toArray();
		result.push({ id: g.id, name: g.name, memberPubkeys: members.map((m) => m.pubkey) });
	}
	groups.value = result;
}

async function requirePublishOk(publish, event) {
	const result = await publish(event);
	if (!result.ok) {
		throw new Error(result.reason || "relay отклонил публикацию");
	}
}

// Монотонный created_at по kind (только группы теперь — kind-3/kind-10000 обзавелись
// СВОИМ монотонным счётчиком внутри contact-runtime.js). См. обоснование там же —
// тот же класс коллизии (lww.js тай-брейкает по id, не связанному с реальным
// порядком публикации, при совпадении created_at в ту же wall-clock секунду).
const lastCreatedAtByKind = new Map();
function nextCreatedAt(kind) {
	const now = Math.floor(Date.now() / 1000);
	const value = Math.max(now, (lastCreatedAtByKind.get(kind) ?? 0) + 1);
	lastCreatedAtByKind.set(kind, value);
	return value;
}

export async function createGroupAction(ownerPubkey, privKey, dbKey, name, publish) {
	const groupId = crypto.randomUUID();
	const event = buildGroupEvent(privKey, { groupId, name, memberPubkeys: [] }, nextCreatedAt("group:" + groupId));
	await requirePublishOk(publish, event);
	await foldGroup(event, privKey, dbKey);
	await refreshGroups(ownerPubkey, dbKey);
	return groupId;
}

function requireGroup(groupId) {
	const group = groups.value.find((g) => g.id === groupId);
	if (!group) throw new Error("группа не найдена: " + groupId);
	return { groupId: group.id, name: group.name, memberPubkeys: group.memberPubkeys };
}

export async function renameGroupAction(ownerPubkey, privKey, dbKey, groupId, newName, publish) {
	const updated = renameGroup(requireGroup(groupId), newName);
	const event = buildGroupEvent(privKey, updated, nextCreatedAt("group:" + groupId));
	await requirePublishOk(publish, event);
	await foldGroup(event, privKey, dbKey);
	await refreshGroups(ownerPubkey, dbKey);
}

export async function addGroupMemberAction(ownerPubkey, privKey, dbKey, groupId, pubkey, publish) {
	const updated = addMember(requireGroup(groupId), pubkey);
	const event = buildGroupEvent(privKey, updated, nextCreatedAt("group:" + groupId));
	await requirePublishOk(publish, event);
	await foldGroup(event, privKey, dbKey);
	// Этап 74 — найдено живой проверкой: симметрично removeGroupMemberAction's
	// revokeIfNoLongerVisible ниже — участник, добавленный в группу, УЖЕ дающую
	// видимость какому-то каналу, раньше никем не догонялся грантом.
	await grantIfNewlyVisible(ownerPubkey, privKey, dbKey, pubkey, groupId, publish);
	await refreshGroups(ownerPubkey, dbKey);
}

export async function removeGroupMemberAction(ownerPubkey, privKey, dbKey, groupId, pubkey, publish) {
	const updated = removeMember(requireGroup(groupId), pubkey);
	const event = buildGroupEvent(privKey, updated, nextCreatedAt("group:" + groupId));
	await requirePublishOk(publish, event);
	await foldGroup(event, privKey, dbKey);
	// Этап 36 (DESIGN.md) — foldGroup уже обновил groupMembers (удалил pubkey из
	// groupId), значит проверка "виден ли ещё через другую группу" читает АКТУАЛЬНОЕ
	// состояние. Отзывает VIEW только если pubkey не виден каналу ни через одну
	// ДРУГУЮ группу, привязанную к нему при создании (F-CH-06).
	await revokeIfNoLongerVisible(ownerPubkey, privKey, dbKey, pubkey, groupId, publish);
	await refreshGroups(ownerPubkey, dbKey);
}

export async function deleteGroupAction(ownerPubkey, privKey, dbKey, groupId, publish) {
	const event = buildAddressableDeletionEvent(privKey, 30050, groupId);
	await requirePublishOk(publish, event);
	await db.transaction("rw", db.table("groups"), db.table("groupMembers"), async () => {
		await db.table("groups").delete([ownerPubkey, groupId]);
		await db.table("groupMembers").where("groupId").equals(groupId).delete();
	});
	await refreshGroups(ownerPubkey, dbKey);
}

// Редизайн интерфейса, этап 7 (CONTRACTS.md) — перенесено ЦЕЛИКОМ из
// signals/discovery.js (удалён, больше никто его не импортировал): грид
// "Хотят познакомиться" переехал с экрана "Обзор" на экран "Люди", тем же
// сигналом/функцией, тот же принцип, что вся остальная контактная логика
// уже живёт в этом файле. `contacts` — уже определён выше в этом же файле,
// отдельного импорта не требует (был cross-file импорт в старом discovery.js).
export const discoveryProfiles = signal([]); // [{pubkey, visible, showChannels, channels, updatedAt}]

// CONTRACTS.md §DISCOVERY — глобальный индикатор "моя карточка сейчас видна
// другим": держится ЗДЕСЬ (не в discovery.jsx), т.к. читается nav-groups.jsx
// на любом экране, не только на самом "Знакомствах". Пишут: connect()
// (transport.js, при каждом подключении) и VisibilitySection (discovery.jsx,
// сразу на любое локальное изменение — включение/выключение/истечение),
// оба — по своему уже загруженному discoverySettings, не дублируют запрос.
export const ownDiscoveryVisible = signal(false);

// Отфильтровано: только visible===true И НЕ уже в contacts (DESIGN.md, этап 46 —
// человек, уже добавленный в контакты, не нуждается в повторном "знакомстве").
// CONTRACTS.md §DISCOVERY, T8 — карточка "чистая", если И bio, И название/
// описание КАЖДОГО показанного канала проходят словарь. Тихо (без объяснений
// пользователю) — тот же принцип, что остальные фильтры этой функции.
function isDiscoveryCardClean(row) {
	if (!isClean(row.bio, stopwords)) return false;
	if (Array.isArray(row.channels)) {
		for (const c of row.channels) {
			if (!isClean(c.name, stopwords) || !isClean(c.description, stopwords) || !isClean(c.rules, stopwords)) return false;
		}
	}
	return true;
}

export async function refreshDiscoveryProfiles(ownerPubkey) {
	const rows = await db.table("discoveryProfiles").toArray();
	// Живой фидбек пользователя — свой же профиль (если сам включил "показывать
	// меня в обзоре") мог попасть в собственную ленту "Знакомств"; защита в
	// дополнение к гейту в contact-runtime.js (тот ловит уже на отправке
	// заявки, этот — чтобы карточка самого себя вообще не появлялась).
	// CONTRACTS.md §DISCOVERY, T4 — visibleUntil: реле может не поддерживать
	// NIP-40 (expiration), читатель обязан отсеивать протухшие карточки сам.
	// T9 — discoveryHidden: скрытые ПОСЛЕ жалобы этим владельцем, один запрос
	// на вызов (не по одному на карточку).
	const nowSec = Math.floor(Date.now() / 1000);

	// CONTRACTS.md §DISCOVERY-REDESIGN, D6 (обязательная часть) — строки, чей
	// visibleUntil истёк БОЛЕЕ СУТОК назад, физически удаляются: кэш чужих
	// карточек иначе растёт бесконечно. Guard visibleUntil > 0 — недавно
	// истёкшие/надгробия (visibleUntil:0) не задеты этим проходом.
	const staleThreshold = nowSec - 86400;
	const stalePubkeys = rows.filter((r) => r.visibleUntil > 0 && r.visibleUntil < staleThreshold).map((r) => r.pubkey);
	if (stalePubkeys.length > 0) {
		await db.table("discoveryProfiles").bulkDelete(stalePubkeys);
	}

	const hiddenPubkeys = new Set(await listHiddenDiscoveryPubkeys(ownerPubkey));
	discoveryProfiles.value = rows.filter(
		(r) =>
			r.visible &&
			r.visibleUntil > nowSec &&
			r.pubkey !== ownerPubkey &&
			!contacts.value.includes(r.pubkey) &&
			!hiddenPubkeys.has(r.pubkey) &&
			isDiscoveryCardClean(r),
	);
}

// Когда контакт стал контактом (секунды) — для карточки контакта. Нет записи или
// состояние не CONTACT — null. Читает то же состояние, что и списки выше.
export function getContactSince(peerPubkey) {
	const state = runtime?.getPeerState(peerPubkey);
	if (!state || state.name !== "CONTACT" || !state.resolvedAt) return null;
	return state.resolvedAt;
}
