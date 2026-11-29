import { generateSecretKey } from "nostr-tools/pure";
import { bytesToHex } from "@noble/hashes/utils.js";
import { keyPackageDeviceId, commitMembershipChange, deserializeState, serializeState, deriveNostrEnvelopeKeys, isKeyPackageLive, keyPackageCredentialPubkey, listMemberDevices, ownLeafIndex } from "../../core/crypto/mls-session.js";
import { wrap as nip59Wrap } from "../../core/crypto/nip59.js";
import { encrypt as nip44Encrypt } from "../../core/crypto/nip44.js";
import { sign } from "../../core/crypto/sign.js";
import { groupEventTemplate } from "../push/self-tag.js";
import { db } from "../../core/store/database.js";
import { getMlsDeviceId } from "./mls-device-id.js";
import { toEncryptedRow, fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { MLS_GROUPS_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";
import { DomainError } from "../errors.js";
import { computeGroupId, isCommitter, rememberOutgoingGroupEvent, getChatGeneration } from "./chat.js";
import { withGroupLock } from "../../core/store/mls-lock.js";
import { bytesToBase64 as encodeBase64 } from "../../core/crypto/bytes-base64.js";
import { record as traceDelivery } from "../../core/diag/delivery-trace.js";

async function requirePublishOk(publish, event) {
	const result = await publish(event);
	if (!result.ok) {
		if (result.reason) throw new Error(result.reason);
		throw new DomainError("relay отклонил публикацию", "errors.relayRejected");
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Мультиустройство, вариант A (FEATURE-SPECS/MULTIDEVICE.md). Новое устройство (своё
// или собеседника) объявляет себя kind 443. Кто и когда добавляет его в 1:1-группу:
//
//  • сначала — другие устройства ТОЙ ЖЕ identity, что и новое, по порядку deviceId
//    среди её листьев в группе: первое — сразу (после короткой паузы SETTLE_MS, пока
//    подписка дочитывает историю 443), второе — через OWN_STEP_MS, и т.д.;
//  • запасной путь — устройства СОБЕСЕДНИКА, если за PEER_FALLBACK_MS от created_at
//    объявления новое устройство всё ещё не в группе (у новой identity нет других
//    живых устройств в группе — тогда сразу). Тоже по порядку deviceId.
//  • если создание объявления неизвестно (старые вызывающие без meta) — прежние
//    правила: свой сиблинг — сразу, устройство контакта — только коммиттер пары.
//
// Перед КАЖДЫМ коммитом состояние перечитывается под withGroupLock и сверяется с
// деревом: устройство уже участник (лист с тем же deviceId) — ничего не делаем.
// Это и есть защита от двойного добавления: второе устройство, проснувшись по таймеру,
// видит, что первое уже справилось (его commit пришёл по #h и применён).
//
// Мёртвый лист: устройство, потерявшее MLS-состояние, входит с НОВЫМ deviceId и в 443
// несёт ["retires", <старый id>] (chat.js, ensureOwnKeyPackagePublished). Лист(ы) той же
// identity со старым id убираются ТЕМ ЖЕ commit'ом, что добавляет новый (Remove+Add).
// Лист с тем же id, но другим ключом (продление пакета живым устройством, создатель
// группы со своим отдельным пакетом) — живой: не трогаем, как и раньше.
// ─────────────────────────────────────────────────────────────────────────────

export const SETTLE_MS = 20_000;
export const OWN_STEP_MS = 2 * 60_000;
export const PEER_FALLBACK_MS = 10 * 60_000;
// Собеседник ОТПРАВЛЯЕТ сообщение в группу, где его ждёт новое устройство контакта.
// Ждать даже 5 минут нельзя: сообщение уходит в старую эпоху, а новое устройство
// прошлые эпохи не читает — одна галочка и тишина. Свои устройства контакта, если
// живы, добавляют раньше (SETTLE_MS / OWN_STEP_MS). Не добавили — лист мёртвый
// (очистка данных, браузер закрыт). Отправляющий добавляет сам, до шифрования.
// Прежний порог 5 минут оставлен числом рядом с правилом: в расчёте задержки не участвует.
export const PEER_SEND_GRACE_MS = 5 * 60_000;

const defaultClock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (h) => clearTimeout(h),
};
let clock = defaultClock;

// Тесты подменяют часы и таймеры (без реального ожидания 10 минут).
export function __setDeviceJoinClockForTests(c) {
	clock = c ? { ...defaultClock, ...c } : defaultClock;
}

function sameBytes(a, b) {
	if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function sortedUniqueDeviceIds(leaves) {
	return [...new Set(leaves.map((l) => l.deviceId))].sort();
}

// Чистая функция: что делать с объявленным устройством в ЭТОЙ группе.
//  member  — уже участник (лист с тем же deviceId; ключ тот же или пакет продлён);
//  add     — листа нет, добавить (в т.ч. совсем новое устройство);
//  replace — листа нет, а есть мёртвый лист retiresDeviceId: Remove + Add одним commit'ом.
// ownLeafIndex — свой лист: его не убираем никогда.
export function planDeviceJoin({ state, targetPubkey, deviceId, retiresDeviceId, ownLeafIndex: mine }) {
	const leaves = listMemberDevices(state);
	if (leaves.some((l) => l.pubkey === targetPubkey && l.deviceId === deviceId)) return { action: "member", removeLeafIndices: [] };
	const dead = retiresDeviceId && retiresDeviceId !== deviceId ? leaves.filter((l) => l.pubkey === targetPubkey && l.deviceId === retiresDeviceId && l.leafIndex !== mine) : [];
	if (dead.length === 0) return { action: "add", removeLeafIndices: [] };
	return { action: "replace", removeLeafIndices: dead.map((l) => l.leafIndex) };
}

// Чистая функция: через сколько мс ЭТО устройство (myPubkey/myDeviceId) должно
// попытаться добавить новое. null — никогда (не моя роль / меня нет в группе).
export function deviceJoinDelayMs({ state, myPubkey, myDeviceId, targetPubkey, deviceId, retiresDeviceId, createdAtSec, nowMs, sending = false }) {
	const leaves = listMemberDevices(state);
	// Мёртвый лист (retires) — не кандидат: он уже никого не добавит.
	const targetSide = sortedUniqueDeviceIds(leaves.filter((l) => l.pubkey === targetPubkey && l.deviceId !== deviceId && l.deviceId !== retiresDeviceId));
	const known = typeof createdAtSec === "number" && Number.isFinite(createdAtSec) && createdAtSec > 0;
	if (targetPubkey === myPubkey) {
		const rank = targetSide.indexOf(myDeviceId);
		if (rank < 0) return null;
		if (!known) return 0;
		return Math.max(0, createdAtSec * 1000 + rank * OWN_STEP_MS - nowMs);
	}
	const mySide = sortedUniqueDeviceIds(leaves.filter((l) => l.pubkey === myPubkey));
	const rank = mySide.indexOf(myDeviceId);
	if (rank < 0) return null;
	if (!known) return isCommitter(myPubkey, targetPubkey) ? 0 : null; // прежнее правило
	// До шифрования этого сообщения. Иначе новое устройство его не увидит никогда.
	if (sending) return 0;
	if (targetSide.length === 0) return Math.max(0, createdAtSec * 1000 + rank * OWN_STEP_MS - nowMs);
	const normal = createdAtSec * 1000 + PEER_FALLBACK_MS + rank * OWN_STEP_MS;
	return Math.max(0, normal - nowMs);
}

// Самое свежее объявление каждого устройства, увиденное этим процессом. Подписка без
// since отдаёт ВСЮ историю 443 в произвольном порядке: старое объявление (например, с
// уже заменённым пакетом) не должно действовать поверх нового.
const latestAnnounceAt = new Map();
// Отложенные попытки: ключ owner:target:device:group → { run, dueMs, timer }.
const pendingJoins = new Map();

function announceKey(ownerPubkey, targetPubkey, deviceId) {
	return `${ownerPubkey}:${targetPubkey}:${deviceId}`;
}

function noteAnnounce(ownerPubkey, targetPubkey, deviceId, createdAtSec) {
	if (typeof createdAtSec !== "number") return true;
	const key = announceKey(ownerPubkey, targetPubkey, deviceId);
	const prev = latestAnnounceAt.get(key);
	if (prev !== undefined && prev > createdAtSec) return false;
	latestAnnounceAt.set(key, createdAtSec);
	return true;
}

function isSuperseded(j) {
	if (typeof j.createdAtSec !== "number") return false;
	const latest = latestAnnounceAt.get(announceKey(j.ownerPubkey, j.targetPubkey, j.deviceId));
	return latest !== undefined && latest > j.createdAtSec;
}

export function cancelDeviceJoinTimers(ownerPubkey) {
	for (const [key, p] of pendingJoins) {
		if (ownerPubkey && !key.startsWith(`${ownerPubkey}:`)) continue;
		if (p.timer !== undefined) clock.clearTimeout(p.timer);
		pendingJoins.delete(key);
	}
}

export function __resetDeviceJoinStateForTests() {
	cancelDeviceJoinTimers();
	latestAnnounceAt.clear();
	handleDeviceAnnounceInFlight.clear();
}

export function pendingDeviceJoinCount(ownerPubkey) {
	let n = 0;
	for (const key of pendingJoins.keys()) if (!ownerPubkey || key.startsWith(`${ownerPubkey}:`)) n++;
	return n;
}

function schedule(j, groupIdHex, dueMs) {
	const key = `${announceKey(j.ownerPubkey, j.targetPubkey, j.deviceId)}:${groupIdHex}`;
	const prev = pendingJoins.get(key);
	if (prev?.timer !== undefined) clock.clearTimeout(prev.timer);
	const entry = { j, groupIdHex, dueMs, timer: undefined };
	entry.timer = clock.setTimeout(() => {
		if (pendingJoins.get(key) !== entry) return;
		pendingJoins.delete(key);
		return considerGroup(j, groupIdHex).catch((e) => console.warn("deviceJoin: отложенная попытка не удалась", j.deviceId, groupIdHex, e));
	}, Math.max(0, dueMs - clock.now()));
	pendingJoins.set(key, entry);
}

// «Перед отправкой своего сообщения»: если по группе висит отложенное добавление, чьё
// время уже пришло (таймер мог не сработать — фоновая вкладка/приложение), выполняем его
// СЕЙЧАС, до отправки. Тогда новое устройство собеседника расшифрует и это сообщение.
// sending=true — вызов перед СВОЕЙ отправкой: устройство добавляется сразу, не через запасной срок.
export async function flushDueDeviceJoins(ownerPubkey, groupIdHex, { sending = false } = {}) {
	const now = clock.now();
	const due = [];
	for (const [key, p] of pendingJoins) {
		if (!key.startsWith(`${ownerPubkey}:`) || p.groupIdHex !== groupIdHex) continue;
		if (!sending && p.dueMs > now) continue;
		if (p.timer !== undefined) clock.clearTimeout(p.timer);
		pendingJoins.delete(key);
		due.push(p);
	}
	for (const p of due) {
		try {
			await considerGroup(p.j, p.groupIdHex, { sending });
		} catch (e) {
			console.warn("deviceJoin: попытка перед отправкой не удалась", p.j.deviceId, groupIdHex, e);
		}
	}
	return due.length;
}

// Одна попытка для одной группы: под локом перечитать, решить, либо закоммитить, либо
// отложить. Всё сетевое (commit 445, Welcome) — под тем же локом, как и раньше.
async function considerGroup(j, groupIdHex, opts = {}) {
	if (typeof j.isLive === "function" && !j.isLive()) return;
	if (isSuperseded(j)) return;
	const result = await withGroupLock(j.ownerPubkey, groupIdHex, () => considerGroupLocked(j, groupIdHex, opts));
	if (result?.scheduleAt !== undefined) schedule(j, groupIdHex, result.scheduleAt);
}

async function considerGroupLocked(j, groupIdHex, { sending = false } = {}) {
	const freshRaw = await db.table("mlsGroups").get([j.ownerPubkey, groupIdHex]);
	if (!freshRaw) return null; // группа исчезла (recreate/удаление) — нечего делать
	const fresh = fromEncryptedRow(freshRaw, j.dbKey);
	const state = deserializeState(fresh.state);

	const plan = planDeviceJoin({ state, targetPubkey: j.targetPubkey, deviceId: j.memberDeviceId, retiresDeviceId: j.retiresDeviceId, ownLeafIndex: ownLeafIndex(state) });
	if (plan.action === "member") {
		await markKnown(j, groupIdHex, plan.action);
		return null;
	}
	const now = clock.now();
	const args = { state, myPubkey: j.ownerPubkey, myDeviceId: j.myDeviceId, targetPubkey: j.targetPubkey, deviceId: j.memberDeviceId, retiresDeviceId: j.retiresDeviceId, createdAtSec: j.createdAtSec, nowMs: now };
	const delay = deviceJoinDelayMs(args);
	if (delay === null) return null;
	// Пауза SETTLE_MS от момента, когда ЭТОТ процесс увидел объявление: подписка за это
	// время дочитывает более свежие 443 того же устройства (тогда эта попытка отменится).
	// Перед своей отправкой паузу не ждём — история 443 к этому моменту давно прочитана.
	const settleAt = typeof j.createdAtSec === "number" && !sending ? j.firstSeenMs + SETTLE_MS : 0;
	const dueAt = Math.max(now + delay, settleAt);
	const actAt = sending ? Math.max(now + deviceJoinDelayMs({ ...args, sending: true }), settleAt) : dueAt;
	if (actAt > now) return { scheduleAt: dueAt };
	if (!isKeyPackageLive(j.wireBytes)) return null;

	traceDelivery("devices.join", { target: j.targetPubkey, deviceId: j.deviceId, groupIdHex, action: plan.action, removed: plan.removeLeafIndices.length });
	await commitJoin(j, groupIdHex, fresh, state, plan.removeLeafIndices);
	return null;
}

async function markKnown(j, groupIdHex) {
	if (j.targetPubkey === j.ownerPubkey) {
		const row = await db.table("knownDevices").get([j.ownerPubkey, j.deviceId]);
		if (row && Array.isArray(row.addedGroupIds) && !row.addedGroupIds.includes(groupIdHex)) {
			row.addedGroupIds.push(groupIdHex);
			await db.table("knownDevices").put(row);
		}
	}
}

async function commitJoin(j, groupIdHex, fresh, state, removeLeafIndices) {
	// Ключ конверта СТАРОЙ (пред-коммитной) эпохи — им пользуются существующие участники,
	// пока не применят коммит (DESIGN.md, "Этап 25", раздел 1c). Захватить ДО коммита.
	const { privateKey: oldEnvPriv, publicKey: oldEnvPub } = await deriveNostrEnvelopeKeys(state);
	const { newSessionState, welcomeWireBytes, commitWireBytes } = await commitMembershipChange(state, { addKeyPackages: [j.wireBytes], removeLeafIndices });
	const generation = Math.max(Number(fresh.generation) || 0, Number(await getChatGeneration(j.ownerPubkey, fresh.contactPubkey)) || 0);
	const genTags = generation > 0 ? [["gen", String(generation)]] : [];

	// Этап 73.5 — М6: переносим (не сбрасываем) счётчики; generation — тоже переносим
	// (раньше терялся при каждом put — и повторный Welcome того же поколения
	// у собеседника опознавался бы неверно).
	await db.table("mlsGroups").put(
		toEncryptedRow(
			{
				ownerPubkey: j.ownerPubkey,
				groupId: groupIdHex,
				contactPubkey: fresh.contactPubkey,
				state: serializeState(newSessionState),
				consecutiveDecryptFailures: fresh.consecutiveDecryptFailures ?? 0,
				desynced: fresh.desynced ?? false,
				installedAt: fresh.installedAt,
				...(fresh.generation !== undefined ? { generation: fresh.generation } : {}),
			},
			MLS_GROUPS_PLAINTEXT_FIELDS,
			j.dbKey,
		),
	);

	// Коммит — существующим участникам (#h, kind 445) под ключом СТАРОЙ эпохи: без него
	// они навсегда застряли бы на старой эпохе (см. историю в DESIGN.md, "Этап 25").
	const commitContent = nip44Encrypt(encodeBase64(commitWireBytes), oldEnvPriv, bytesToHex(oldEnvPub));
	const commitEvent = sign(groupEventTemplate(j.privKey, groupIdHex, commitContent), generateSecretKey());
	await rememberOutgoingGroupEvent(j.ownerPubkey, commitEvent.id, j.dbKey);
	await requirePublishOk(j.publish, commitEvent);

	if (j.targetPubkey === j.ownerPubkey) {
		// Своё устройство: Welcome себе, contactPubkey — в теге (rumor.pubkey тоже я),
		// gen — чтобы устройство со старой группой этой пары её заменило.
		const welcomeEvent = nip59Wrap(
			{ kind: 444, content: encodeBase64(welcomeWireBytes), tags: [["contact", fresh.contactPubkey], ...genTags] },
			j.privKey,
			j.ownerPubkey,
		);
		await requirePublishOk(j.publish, welcomeEvent);
		const row = (await db.table("knownDevices").get([j.ownerPubkey, j.deviceId])) ?? { ownerPubkey: j.ownerPubkey, deviceId: j.deviceId, wireBytes: j.wireBytes, addedGroupIds: [] };
		if (!Array.isArray(row.addedGroupIds)) row.addedGroupIds = [];
		if (!row.addedGroupIds.includes(groupIdHex)) row.addedGroupIds.push(groupIdHex);
		row.wireBytes = j.wireBytes;
		await db.table("knownDevices").put(row);
	} else {
		const welcomeEvent = nip59Wrap({ kind: 444, content: encodeBase64(welcomeWireBytes), tags: genTags }, j.privKey, j.targetPubkey);
		await requirePublishOk(j.publish, welcomeEvent);
		await db.table("knownContactDevices").put({ ownerPubkey: j.ownerPubkey, contactPubkey: j.targetPubkey, deviceId: j.deviceId, wireBytes: j.wireBytes });
	}
}

// Первый анонс устройства часто уже просрочен (kind 443 живёт ~15 суток и
// остаётся на реле). Запоминаем самые свежие байты — для бухгалтерии/диагностики;
// решения принимаются по дереву группы, не по этой таблице.
async function rememberSiblingKeyPackage(ownerPubkey, deviceId, wireBytes, createdAtSec) {
	let knownRow = await db.table("knownDevices").get([ownerPubkey, deviceId]);
	if (!knownRow) {
		knownRow = { ownerPubkey, deviceId, wireBytes, addedGroupIds: [], ...(typeof createdAtSec === "number" ? { announceCreatedAt: createdAtSec } : {}) };
		await db.table("knownDevices").put(knownRow);
		return knownRow;
	}
	if (!Array.isArray(knownRow.addedGroupIds)) knownRow.addedGroupIds = [];
	const newer = typeof createdAtSec === "number" ? createdAtSec >= (knownRow.announceCreatedAt ?? 0) : knownRow.addedGroupIds.length === 0;
	if (newer && wireBytes && !sameBytes(knownRow.wireBytes, wireBytes)) {
		knownRow = { ...knownRow, wireBytes, ...(typeof createdAtSec === "number" ? { announceCreatedAt: createdAtSec } : {}) };
		await db.table("knownDevices").put(knownRow);
	}
	return knownRow;
}

// АДВЕРСАРНО НАЙДЕНО (этап 72): два конкурентных вызова для ОДНОГО И ТОГО ЖЕ
// (owner, announcer, deviceId) — редоставка того же 443 живой подпиской либо гонка
// с syncDeviceMembership — коалесцируются в одно выполнение. Межпроцессную гонку
// (два устройства) закрывает другое: перечитка дерева под локом + порядок ролей выше.
const handleDeviceAnnounceInFlight = new Map();

// Единая точка входа для ОДНОГО входящего kind:443-анонса (живая подписка, этап 72).
// meta (необязательно, новые вызывающие): { createdAt — created_at события (сек),
// tags — теги события (для ["retires", id]), isLive — жив ли ещё сеанс (для таймеров) }.
export async function handleDeviceAnnounce(ownerPubkey, privKey, dbKey, publish, announcerPubkey, deviceId, wireBytes, meta = {}) {
	if (!deviceId) return;
	// Подпись 443 подтверждает автора события, не личность внутри пакета.
	// Чужой credential в группе не публикуем и в knownContactDevices не пишем.
	if (keyPackageCredentialPubkey(wireBytes) !== announcerPubkey) return;
	const createdAtSec = typeof meta.createdAt === "number" ? meta.createdAt : undefined;
	if (!noteAnnounce(ownerPubkey, announcerPubkey, deviceId, createdAtSec)) return; // есть свежее

	const key = `${announceKey(ownerPubkey, announcerPubkey, deviceId)}:${createdAtSec ?? "?"}`;
	const inFlight = handleDeviceAnnounceInFlight.get(key);
	if (inFlight) return inFlight;

	const promise = (async () => {
		const myDeviceId = await getMlsDeviceId(ownerPubkey, dbKey);
		if (announcerPubkey === ownerPubkey && (deviceId === myDeviceId || keyPackageDeviceId(wireBytes) === myDeviceId)) return;
		const j = {
			ownerPubkey,
			privKey,
			dbKey,
			publish,
			myDeviceId,
			targetPubkey: announcerPubkey,
			deviceId,
			// Идентичность листа — из credential пакета ("pubkey:deviceId"); у наших клиентов
			// совпадает с тегом device, но дерево сверяем именно по ней.
			memberDeviceId: keyPackageDeviceId(wireBytes) ?? deviceId,
			wireBytes,
			createdAtSec,
			retiresDeviceId: Array.isArray(meta.tags) ? (meta.tags.find((t) => t[0] === "retires" && typeof t[1] === "string")?.[1] ?? null) : null,
			firstSeenMs: clock.now(),
			isLive: meta.isLive,
		};

		let groupIds;
		if (announcerPubkey === ownerPubkey) {
			await rememberSiblingKeyPackage(ownerPubkey, deviceId, wireBytes, createdAtSec);
			groupIds = (await db.table("mlsGroups").where("ownerPubkey").equals(ownerPubkey).primaryKeys()).map((k) => k[1]);
		} else {
			groupIds = [bytesToHex(computeGroupId(ownerPubkey, announcerPubkey))];
		}
		for (const groupIdHex of groupIds) {
			// Одно повреждённое объявление или сбой коммита в одной группе не прерывает
			// остальные (этап 25: «не ронять батч»).
			try {
				await considerGroup(j, groupIdHex);
			} catch (e) {
				console.warn("handleDeviceAnnounce: не удалось добавить устройство в группу", deviceId, groupIdHex, e);
			}
		}
	})().finally(() => handleDeviceAnnounceInFlight.delete(key));

	handleDeviceAnnounceInFlight.set(key, promise);
	return promise;
}

// Вход: все свои 443 разом (fetchOwnKeyPackageAnnounces). По каждому устройству —
// только САМОЕ СВЕЖЕЕ объявление (если известен createdAt), дальше — тот же путь.
export async function syncDeviceMembership(ownerPubkey, privKey, dbKey, publish, fetchOwnKeyPackageAnnounces, meta = {}) {
	const announces = await fetchOwnKeyPackageAnnounces();
	const newest = new Map();
	const legacy = [];
	for (const announce of announces) {
		if (!announce.deviceId) continue;
		// Credential всегда сверяется с владельцем: вызов без eventPubkey
		// иначе запишет пакет Боба как сиблинга Алисы. eventPubkey, если
		// передан, должен совпасть с тем же credential.
		const credentialPubkey = keyPackageCredentialPubkey(announce.wireBytes);
		if (credentialPubkey !== ownerPubkey) continue;
		if (typeof announce.eventPubkey === "string" && credentialPubkey !== announce.eventPubkey) continue;
		if (typeof announce.createdAt !== "number") {
			legacy.push(announce);
			continue;
		}
		const prev = newest.get(announce.deviceId);
		if (!prev || prev.createdAt < announce.createdAt) newest.set(announce.deviceId, announce);
	}
	for (const announce of [...legacy, ...newest.values()]) {
		try {
			await handleDeviceAnnounce(ownerPubkey, privKey, dbKey, publish, ownerPubkey, announce.deviceId, announce.wireBytes, { createdAt: announce.createdAt, tags: announce.tags, isLive: meta.isLive });
		} catch (e) {
			console.warn("syncDeviceMembership: не удалось обработать устройство", announce.deviceId, e);
		}
	}
}
