// Этап 49, п.2 (CONTACTS-FSM.md §3) — imperative shell: держит Map<peerPubkey,
// peerState> для ВСЕХ известных peer'ов владельца, исполняет команды reduce()/
// reconcileList() (contact-fsm.js), маршрутизирует входящие gift-wrapped rumor'ы.
// Написан Claude напрямую (интеграция с Dexie/transport.js, миграция legacy-таблиц —
// решение 13a, не рутина для воркера).

import { reduce, reconcileList, applyDecision } from "./contact-fsm.js";
import {
	CONTACT_REQUEST_KIND,
	buildContactRequestRumor,
	CONTACT_ACCEPTED_KIND,
	buildContactAcceptedRumor,
	CONTACT_REJECTED_KIND,
	buildContactRejectedRumor,
	ACQUAINT_CANCELLED_KIND,
	buildAcquaintCancelledRumor,
	CONTACT_REMOVED_KIND,
	buildContactRemovedRumor,
} from "./requests.js";
import { enqueue } from "../../core/store/outbox.js";
import { buildContactListEvent, buildMuteListEvent, parseContactListEvent } from "./contacts.js";
import {
	CONTACT_DECISIONS_KIND,
	buildDecisionsEvent,
	parseDecisionsEvent,
	isDecisionsEvent,
	mergeDecisions,
	decisionsAddTo,
	decisionsFromRelationships,
	fillDecisions,
} from "./decisions.js";
import { mergeEvents } from "../../core/sync/g-set.js";
import { wrap as nip59Wrap } from "../../core/crypto/nip59.js";
import { db } from "../../core/store/database.js";
import { toEncryptedRow, fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { CONTACT_RELATIONSHIPS_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";

function noneState(peer) {
	return { name: "NONE", peerPubkey: peer, resolvedAt: 0, greeting: null };
}

function rowToPeerState(row, dbKey) {
	const decrypted = fromEncryptedRow(row, dbKey);
	return {
		name: decrypted.state,
		peerPubkey: decrypted.peer,
		resolvedAt: decrypted.resolvedAt ?? 0,
		greeting: decrypted.greeting ?? null,
		sentAt: decrypted.sentAt ?? null,
	};
}

function peerStateToRow(ownerPubkey, peerState, dbKey) {
	return toEncryptedRow(
		{
			owner: ownerPubkey,
			peer: peerState.peerPubkey,
			state: peerState.name,
			resolvedAt: peerState.resolvedAt ?? 0,
			sentAt: peerState.sentAt ?? null,
			greeting: peerState.greeting ?? null,
		},
		CONTACT_RELATIONSHIPS_PLAINTEXT_FIELDS,
		dbKey,
	);
}

// Развилка (этап 49, задача 3): миграция contactRequests (зашифрована, нужен dbKey)
// отложена до unlock — Dexie upgrade-транзакция (database.js, db.version(15)) не имеет
// доступа к dbKey. Идемпотентна ПО КОНСТРУКЦИИ: успешный перенос очищает исходные
// строки, повторный вызов (следующий connect() той же сессии) находит их уже пустыми
// и ничего не делает — отдельный флаг "миграция завершена" не нужен.
export async function migrateLegacyContactTables(ownerPubkey, dbKey) {
	const now = Math.floor(Date.now() / 1000);
	const rels = db.table("contactRelationships");

	const contactRows = await db.table("contacts").where("owner").equals(ownerPubkey).toArray();
	for (const row of contactRows) {
		await rels.put(peerStateToRow(ownerPubkey, { peerPubkey: row.pubkey, name: "CONTACT", resolvedAt: now, greeting: null, sentAt: null }, dbKey));
	}

	const blockedRows = await db.table("blockedContacts").where("owner").equals(ownerPubkey).toArray();
	for (const row of blockedRows) {
		await rels.put(peerStateToRow(ownerPubkey, { peerPubkey: row.pubkey, name: "BLOCKED", resolvedAt: now, greeting: null, sentAt: null }, dbKey));
	}

	// БЛОКИРОВКА приоритетнее входящей заявки (тот же принцип, что уже действующий
	// blockContactAction сегодня — "две категории взаимоисключающие, не показываются
	// одновременно"), поэтому строки contacts/blockedContacts обработаны ВЫШЕ.
	const requestRows = await db.table("contactRequests").where("owner").equals(ownerPubkey).toArray();
	for (const row of requestRows) {
		const decrypted = fromEncryptedRow(row, dbKey);
		const existingRow = await rels.get([ownerPubkey, decrypted.senderPubkey]);
		if (existingRow && fromEncryptedRow(existingRow, dbKey).state === "BLOCKED") continue;
		await rels.put(
			peerStateToRow(ownerPubkey, { peerPubkey: decrypted.senderPubkey, name: "INCOMING_PENDING", resolvedAt: 0, greeting: decrypted.greeting, sentAt: null }, dbKey),
		);
	}

	await db.transaction("rw", db.table("contacts"), db.table("blockedContacts"), db.table("contactRequests"), async () => {
		await db.table("contacts").where("owner").equals(ownerPubkey).delete();
		await db.table("blockedContacts").where("owner").equals(ownerPubkey).delete();
		await db.table("contactRequests").where("owner").equals(ownerPubkey).delete();
	});
}

// Найдено живым фидбеком пользователя — sendRequest(peer) не проверял peer !==
// ownerPubkey: заявка "самому себе" реально отправлялась и реально приходила
// (INCOMING_PENDING на собственный pubkey). Корень — не в UI (npub можно
// скопировать и вставить куда угодно, включая собственный), а в самом
// FSM-диспетчере — единственное надёжное место поймать это для ЛЮБОГО
// вызывающего (discovery.jsx/contacts.jsx уже сегодня, и любой будущий путь).
export class SelfContactRequestError extends Error {
	constructor() {
		super("нельзя отправить заявку самому себе");
		this.name = "SelfContactRequestError";
		this.key = "errors.cannotAddSelf";
	}
}

// Сколько ждать ответа relay на одну публикацию, прежде чем отдать событие в outbox.
// Очередь dispatch ниже идёт строго по одному, зависший publish не должен
// блокировать все следующие действия с контактами.
export const PUBLISH_TIMEOUT_MS = 20_000;

const RUMOR_KIND_TO_EVENT_TYPE = {
	[CONTACT_REQUEST_KIND]: "REMOTE_REQUEST",
	[CONTACT_ACCEPTED_KIND]: "REMOTE_ACCEPT",
	[CONTACT_REJECTED_KIND]: "REMOTE_REJECT",
	[ACQUAINT_CANCELLED_KIND]: "REMOTE_CANCEL",
	[CONTACT_REMOVED_KIND]: "REMOTE_REMOVED",
};

// publish/privKey/ownerPubkey/dbKey — инъецируемые (тот же DI-приём, что
// createCallRuntime, call-runtime.js этап 48): тесты подставляют фейковый publish
// и реальные (тестовые) ключи, без сети/окружения браузера.
export function createContactRuntime(options) {
	const {
		ownerPubkey,
		privKey,
		dbKey,
		publish,
		onStateChange = () => {},
		onJournal = () => {},
		onOutbox = () => {},
		publishTimeoutMs = PUBLISH_TIMEOUT_MS,
		// true — входящие rumor 3001/3004/3005/3006/3014 держатся в памяти, пока
		// не загружен документ решений с реле (markDecisionsSynced). Иначе старая,
		// давно отклонённая заявка успевает стать «входящей» с уведомлением раньше,
		// чем придёт решение. Без флага (тесты, старые вызовы) — как раньше.
		holdUntilDecisions = false,
	} = options;

	let relationships = new Map();

	// Документ решений (decisions.js). decisions — всё известное этому устройству
	// (реле + свои решения), relayDecisions — содержимое САМОГО СВЕЖЕГО документа,
	// который должен лежать на реле (replaceable: реле хранит один, не объединение
	// всех виденных), relayDocAt/relayDocId — его created_at/id. Публикация нужна,
	// когда decisions что-то добавляет к relayDecisions. До загрузки с реле не публикуем вовсе: свежая установка
	// иначе заменила бы полный документ на реле своим почти пустым.
	let decisions = new Map();
	let relayDecisions = new Map();
	let relayDocAt = 0;
	let relayDocId = null;
	let decisionsReady = !holdUntilDecisions;
	let decisionsPublishPending = false;
	let lastDecisionsCreatedAt = 0;
	const heldRumors = [];
	const heldRumorIds = new Set();
	const MAX_HELD_RUMORS = 1000;

	// Монотонный created_at по kind — тот же приём и то же обоснование, что
	// nextCreatedAt в ui/signals/contacts.js (этап 23-довесок): kind-3/kind-10000
	// в ту же wall-clock секунду иначе тай-брейкаются по id (lww.js), никак не
	// связанному с реальным порядком публикации.
	const lastCreatedAtByKind = new Map();
	function nextCreatedAt(kind) {
		const now = Math.floor(Date.now() / 1000);
		const value = Math.max(now, (lastCreatedAtByKind.get(kind) ?? 0) + 1);
		lastCreatedAtByKind.set(kind, value);
		return value;
	}

	// Один ход часов на peer для rumor 3001/3004/3005/3006/3014. Считается уже
	// после reduce(): created_at строго новее локального resolvedAt и прошлого
	// rumor этого запуска. Иначе удаление, ушедшее на секунду вперёд, в ту же
	// стенную секунду отбрасывает новую заявку. Гейт createdAt > resolvedAt не
	// ослабляем — вперёд двигается метка rumor, не сравнение.
	const lastRumorAtByPeer = new Map();
	function nextRumorCreatedAt(peer) {
		const floor = Math.floor(Date.now() / 1000);
		const prior = getState(peer).resolvedAt || 0;
		const value = Math.max(floor, prior + 1, (lastRumorAtByPeer.get(peer) ?? 0) + 1);
		lastRumorAtByPeer.set(peer, value);
		return value;
	}

	async function load() {
		await migrateLegacyContactTables(ownerPubkey, dbKey);
		const rows = await db.table("contactRelationships").where("owner").equals(ownerPubkey).toArray();
		relationships = new Map(
			rows.map((row) => {
				const state = rowToPeerState(row, dbKey);
				return [state.peerPubkey, state];
			}),
		);
	}

	function getState(peer) {
		return relationships.get(peer) ?? noneState(peer);
	}

	async function persist(peer) {
		const state = relationships.get(peer);
		if (!state) return;
		await db.table("contactRelationships").put(peerStateToRow(ownerPubkey, state, dbKey));
	}

	function peersByState(stateName) {
		const result = [];
		for (const state of relationships.values()) {
			if (state.name === stateName) result.push(state.peerPubkey);
		}
		return result;
	}

	// Возвращает { sent, queued, reason }: sent — relay подтвердил, queued — событие лежит в
	// outbox и уйдёт позже. Раньше результат терялся, и пользователь не узнавал, что
	// согласие или список ушли «в очередь», а не собеседнику.
	async function publishOrEnqueue(event) {
		let timer;
		try {
			const result = await Promise.race([
				publish(event),
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error("publish: нет ответа за " + Math.round(publishTimeoutMs / 1000) + " с")), publishTimeoutMs);
				}),
			]);
			if (result?.ok) return { sent: true, queued: false, reason: null };
			await enqueue(event, dbKey);
			return { sent: false, queued: true, reason: String(result?.reason ?? result?.message ?? "relay не принял") };
		} catch (e) {
			await enqueue(event, dbKey);
			return { sent: false, queued: true, reason: String(e?.message ?? e) };
		} finally {
			clearTimeout(timer);
		}
	}

	// Что ушло в outbox за текущий dispatch (для onOutbox и результата действия).
	let outboxNotes = null;
	function note(cmd, outcome) {
		if (outcome?.queued) outboxNotes?.push({ command: cmd.type, peer: cmd.peer ?? null, reason: outcome.reason });
	}

	async function executeCommand(cmd) {
		switch (cmd.type) {
			case "PUBLISH_REQUEST":
				note(cmd, await publishOrEnqueue(nip59Wrap(buildContactRequestRumor(cmd.greeting, nextRumorCreatedAt(cmd.peer)), privKey, cmd.peer)));
				return;
			case "PUBLISH_ACCEPT":
				note(cmd, await publishOrEnqueue(nip59Wrap(buildContactAcceptedRumor(nextRumorCreatedAt(cmd.peer)), privKey, cmd.peer)));
				return;
			case "PUBLISH_REJECT":
				note(cmd, await publishOrEnqueue(nip59Wrap(buildContactRejectedRumor(nextRumorCreatedAt(cmd.peer)), privKey, cmd.peer)));
				return;
			case "PUBLISH_CANCEL":
				note(cmd, await publishOrEnqueue(nip59Wrap(buildAcquaintCancelledRumor(nextRumorCreatedAt(cmd.peer)), privKey, cmd.peer)));
				return;
			case "PUBLISH_REMOVED": {
				const wrapped = nip59Wrap(buildContactRemovedRumor(nextRumorCreatedAt(cmd.peer)), privKey, cmd.peer);
				note(cmd, await publishOrEnqueue(wrapped));
				return;
			}
			case "UPDATE_CONTACTS_LIST": {
				const event = buildContactListEvent(privKey, peersByState("CONTACT"), nextCreatedAt(3));
				// OK:false раньше терялся молча, таймаут ронял уже сохранённый контакт
				// без повтора: на реле оставался старый kind 3. Повтор — через outbox.
				note(cmd, await publishOrEnqueue(event));
				return;
			}
			case "UPDATE_MUTE_LIST": {
				const event = buildMuteListEvent(privKey, peersByState("BLOCKED"), nextCreatedAt(10000));
				note(cmd, await publishOrEnqueue(event));
				return;
			}
			case "PUBLISH_DECISIONS":
				note(cmd, await publishDecisions());
				return;
			case "UPSERT":
			case "DELETE":
				// DELETE переводит строку в state:"NONE" (не физическое удаление, см.
				// CONTACTS-FSM.md §2 примечание) — Map уже несёт это состояние к моменту
				// исполнения команды, поэтому обе ветки просто персистят ТЕКУЩИЙ peerState.
				await persist(cmd.peer);
				return;
			case "EMIT":
				onStateChange(cmd.peer, cmd.stateName);
				return;
			case "LOG_JOURNAL":
				onJournal(cmd.entry);
				return;
		}
	}

	// Сначала локальная запись и сигнал в UI, потом сеть. Иначе таймаут kind 3
	// (или любого rumor) обрывал цепочку: память уже CONTACT, IndexedDB и экран
	// оставались на исходящей заявке, а повтор того же 3004 в CONTACT молча
	// игнорировался. Список и rumor при сбое не теряются — publishOrEnqueue.
	const LOCAL_COMMANDS = new Set(["UPSERT", "DELETE", "EMIT", "LOG_JOURNAL"]);

	async function dispatchNow(peer, fsmEvent) {
		const current = getState(peer);
		const now = typeof fsmEvent.now === "number" ? fsmEvent.now : Math.floor(Date.now() / 1000);
		const result = reduce(current, { ...fsmEvent, peer, now });
		const decision = decisionFor(fsmEvent.type, current, result.state, now);
		let nextState = result.state;
		if (decision) {
			decisions = mergeDecisions(decisions, new Map([[peer, decision]]));
			// Разблокировка двигает resolvedAt к метке «снято»: заявки, присланные,
			// пока человек был заблокирован, не всплывают после перезапуска (и так
			// же на других устройствах, где «снято» применит applyDecision).
			if (decision.s === "cleared") nextState = { ...nextState, resolvedAt: decision.at };
		}
		relationships.set(peer, nextState);
		const commands = [
			...result.commands.filter((command) => LOCAL_COMMANDS.has(command.type)),
			...result.commands.filter((command) => !LOCAL_COMMANDS.has(command.type)),
		];
		if (decision) commands.push({ type: "PUBLISH_DECISIONS", peer });
		const notes = [];
		outboxNotes = notes;
		try {
			for (const command of commands) {
				await executeCommand(command);
			}
		} finally {
			outboxNotes = null;
		}
		if (notes.length > 0) {
			try {
				onOutbox({ peer, event: fsmEvent.type, items: notes });
			} catch {
				// слушатель не должен ломать цепочку
			}
		}
		return { state: nextState.name, queued: notes };
	}

	// Какие действия пользователя попадают в документ решений. Ответы собеседника
	// (3005/3006/3014) не нужны: это gift wrap мне, реле отдаст их и новой
	// установке. Согласие и новая заявка — тоже нет: их отражает kind 3, а старая
	// запись документа с меньшим at не перебьёт более свежий resolvedAt.
	function decisionFor(type, before, after, now) {
		if (type === "USER_REJECT" && after.name === "REJECTED_BY_ME" && before.name !== "REJECTED_BY_ME") return { s: "rejected", at: after.resolvedAt };
		if (type === "USER_REMOVE_CONTACT" && before.name === "CONTACT" && after.name === "NONE") return { s: "removed", at: after.resolvedAt };
		if (type === "USER_BLOCK" && after.name === "BLOCKED" && before.name !== "BLOCKED") return { s: "blocked", at: after.resolvedAt };
		if (type === "USER_UNBLOCK" && before.name === "BLOCKED" && after.name === "NONE") {
			const at = Math.max(now, (before.resolvedAt || 0) + 1, (decisions.get(before.peerPubkey)?.at ?? 0) + 1);
			return { s: "cleared", at };
		}
		return null;
	}

	async function publishDecisions() {
		if (!decisionsReady) {
			decisionsPublishPending = true;
			return null;
		}
		const createdAt = Math.max(nextCreatedAt(CONTACT_DECISIONS_KIND), lastDecisionsCreatedAt + 1);
		lastCreatedAtByKind.set(CONTACT_DECISIONS_KIND, createdAt);
		lastDecisionsCreatedAt = createdAt;
		const event = buildDecisionsEvent(privKey, decisions, createdAt);
		// Своя копия в таблице events — следующий вход прочтёт её и без реле.
		try {
			await mergeEvents([event]);
		} catch {
			// локальная копия необязательна — решения есть и в contactRelationships
		}
		relayDecisions = new Map(decisions);
		relayDocAt = createdAt;
		relayDocId = event.id;
		return publishOrEnqueue(event);
	}

	// Задача в той же очереди, что dispatch: применение документа не должно
	// перемешиваться с действием пользователя над тем же peer.
	function enqueueTask(fn) {
		const run = dispatchChain.then(fn);
		dispatchChain = run.catch(() => {});
		return run;
	}

	async function applyKnownDecisions() {
		let changed = 0;
		for (const [peer, decision] of decisions) {
			const current = getState(peer);
			const result = applyDecision(current, decision);
			if (result.state === current) continue;
			relationships.set(peer, result.state);
			for (const command of result.commands) await executeCommand(command);
			changed++;
		}
		return changed;
	}

	// events — kind 30078 владельца (с реле, из таблицы events, из живой
	// подписки). Битые и чужие пропускаются. Возвращает число peer'ов, чьё
	// состояние изменилось.
	function applyDecisionEvents(events) {
		return enqueueTask(async () => {
			let incoming = new Map();
			let newest = null;
			for (const event of events ?? []) {
				if (!isDecisionsEvent(event) || event.pubkey !== ownerPubkey) continue;
				try {
					const parsed = parseDecisionsEvent(event, privKey);
					incoming = mergeDecisions(incoming, parsed);
					lastDecisionsCreatedAt = Math.max(lastDecisionsCreatedAt, event.created_at || 0);
					if (!newest || event.created_at > newest.event.created_at) newest = { event, parsed };
				} catch {
					// не расшифровался — не применяем, не роняем остальные
				}
			}
			// Документ новее (или той же секунды, но другой) того, что считаем лежащим
			// на реле, — значит, на реле теперь он: сравниваем уже с ним. Иначе
			// устаревший документ другого устройства молча стёр бы наши записи.
			if (newest && (newest.event.created_at > relayDocAt || (newest.event.created_at === relayDocAt && newest.event.id !== relayDocId))) {
				relayDecisions = newest.parsed;
				relayDocAt = newest.event.created_at;
				relayDocId = newest.event.id;
			}
			decisions = mergeDecisions(decisions, incoming);
			const changed = await applyKnownDecisions();
			// Пришёл документ без того, что знает это устройство (другое устройство
			// опубликовало раньше, чем увидело наш) — дополняем. Устройства сходятся:
			// после слияния документы одинаковые, повторной публикации нет.
			if (decisionsReady && decisionsAddTo(decisions, relayDecisions)) await publishDecisions();
			return changed;
		});
	}

	// Документ с реле загружен (EOSE, даже пустой). Решения, принятые до этой
	// версии или офлайн, переносятся в документ (миграция), держимые rumor
	// обрабатываются уже поверх resolvedAt из документа.
	function markDecisionsSynced() {
		return enqueueTask(async () => {
			const wasReady = decisionsReady;
			decisionsReady = true;
			decisions = fillDecisions(decisions, decisionsFromRelationships(relationships.values()));
			if (decisionsPublishPending || decisionsAddTo(decisions, relayDecisions)) {
				decisionsPublishPending = false;
				const outcome = await publishDecisions();
				if (outcome?.queued) {
					try {
						onOutbox({ peer: null, event: "DECISIONS_SYNC", items: [{ command: "PUBLISH_DECISIONS", peer: null, reason: outcome.reason }] });
					} catch {}
				}
			}
			const held = heldRumors.splice(0);
			heldRumorIds.clear();
			for (const rumor of held) {
				await dispatchNow(rumor.pubkey, rumorToEvent(rumor));
			}
			return { wasReady, released: held.length };
		});
	}

	function decisionsSnapshot() {
		return { ready: decisionsReady, held: heldRumors.length, entries: decisions.size };
	}

	// События идут строго по одному. Раньше два согласия подряд при медленной публикации
	// делили общий relationships: kind 3 первого успевал собраться уже с контактом второго
	// и уходил позже него, а outboxNotes/лента команд перемешивались.
	let dispatchChain = Promise.resolve();
	function dispatch(peer, fsmEvent) {
		const run = dispatchChain.then(() => dispatchNow(peer, fsmEvent));
		dispatchChain = run.catch(() => {});
		return run;
	}

	function sendRequest(peer, greeting = "") {
		if (peer === ownerPubkey) throw new SelfContactRequestError();
		return dispatch(peer, { type: "USER_SEND_REQUEST", greeting });
	}
	function accept(peer) {
		return dispatch(peer, { type: "USER_ACCEPT" });
	}
	function reject(peer) {
		return dispatch(peer, { type: "USER_REJECT" });
	}
	function cancel(peer) {
		return dispatch(peer, { type: "USER_CANCEL" });
	}
	function block(peer) {
		return dispatch(peer, { type: "USER_BLOCK" });
	}
	function unblock(peer) {
		return dispatch(peer, { type: "USER_UNBLOCK" });
	}
	function removeContact(peer) {
		return dispatch(peer, { type: "USER_REMOVE_CONTACT" });
	}

	function rumorToEvent(rumor) {
		const type = RUMOR_KIND_TO_EVENT_TYPE[rumor.kind];
		const event = { type, createdAt: rumor.created_at };
		if (type === "REMOTE_REQUEST") event.greeting = rumor.content ?? "";
		return event;
	}

	async function handleIncomingRumor(rumor) {
		const type = RUMOR_KIND_TO_EVENT_TYPE[rumor.kind];
		if (!type) return;
		if (!decisionsReady) {
			// Держим до загрузки документа решений (уведомления — тоже: их даёт
			// LOG_JOURNAL уже при обработке). Повтор того же rumor не копим.
			const key = rumor.id ?? `${rumor.pubkey}:${rumor.kind}:${rumor.created_at}`;
			if (heldRumorIds.has(key)) return;
			if (heldRumors.length >= MAX_HELD_RUMORS) {
				const dropped = heldRumors.shift();
				heldRumorIds.delete(dropped.id ?? `${dropped.pubkey}:${dropped.kind}:${dropped.created_at}`);
			}
			heldRumorIds.add(key);
			heldRumors.push(rumor);
			return;
		}
		await dispatch(rumor.pubkey, rumorToEvent(rumor));
	}

	// Старый публичный kind 10000 переиздаётся закрытым (тот же набор BLOCKED).
	function republishMuteList() {
		return enqueueTask(async () => {
			const event = buildMuteListEvent(privKey, peersByState("BLOCKED"), nextCreatedAt(10000));
			try {
				await mergeEvents([event]);
			} catch {
				// без локальной копии следующий вход просто переиздаст ещё раз
			}
			return publishOrEnqueue(event);
		});
	}

	// Чужой kind 3, в котором есть я, и он не старше моей исходящей заявки.
	// 3004 мог не дойти (нет since у входящих gift wrap, обрыв сокета). Список
	// собеседника публикуется в момент согласия и это тот же факт. Старый список
	// до заявки не подходит: иначе неудалённый kind 3 воскресил бы контакт.
	async function notePeerContactList(event) {
		if (event?.kind !== 3 || event.pubkey === ownerPubkey) return false;
		if (!parseContactListEvent(event).includes(ownerPubkey)) return false;
		const createdAt = event.created_at;
		if (typeof createdAt !== "number") return false;
		const state = getState(event.pubkey);
		if (state.name !== "OUTGOING_PENDING") return false;
		if (typeof state.sentAt !== "number") return false;
		if (createdAt < state.sentAt) return false;
		if (createdAt <= (state.resolvedAt || 0)) return false;
		await dispatch(event.pubkey, { type: "REMOTE_ACCEPT", createdAt });
		return true;
	}

	// created_at последнего применённого списка по виду: более старый снимок, пришедший
	// позже (живая подписка отдаёт не по порядку), нельзя применять поверх нового.
	const lastListAppliedAt = { contacts: 0, mute: 0 };

	async function reconcileOne(listKind, pubkeySet, createdAt) {
		if (createdAt < lastListAppliedAt[listKind]) return false;
		lastListAppliedAt[listKind] = createdAt;
		const result = reconcileList(relationships, listKind, pubkeySet, createdAt);
		relationships = result.relationships;
		for (const command of result.commands) {
			await executeCommand(command);
		}
		return true;
	}

	function reconcileContactList(pubkeySet, createdAt) {
		return reconcileOne("contacts", pubkeySet, createdAt);
	}

	function reconcileMuteList(pubkeySet, createdAt) {
		return reconcileOne("mute", pubkeySet, createdAt);
	}

	function getPeerState(peer) {
		return relationships.get(peer) ?? null;
	}

	// Для «Диагностики»: состояния без приветствий и ключей, только pubkey собеседников и метки времени.
	function snapshot() {
		return [...relationships.values()].map((s) => ({ peer: s.peerPubkey, state: s.name, resolvedAt: s.resolvedAt ?? 0, sentAt: s.sentAt ?? null }));
	}

	function listPeersByState(stateName) {
		return [...relationships.values()].filter((state) => state.name === stateName);
	}

	return {
		load,
		sendRequest,
		accept,
		reject,
		cancel,
		block,
		unblock,
		removeContact,
		handleIncomingRumor,
		notePeerContactList,
		reconcileContactList,
		reconcileMuteList,
		applyDecisionEvents,
		markDecisionsSynced,
		decisionsSnapshot,
		republishMuteList,
		getPeerState,
		listPeersByState,
		snapshot,
	};
}
