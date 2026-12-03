import { test } from "node:test";
import assert from "node:assert/strict";
import { reduce, reconcileList } from "../src/domain/contacts/contact-fsm.js";

// Этап 49 — CONTACTS-FSM.md, §4 (тест-спека). Табличные тесты: строка =
// (peerState_in, event) ⇒ (peerState_out, commands). Нет polite/impolite
// тайбрейкера (в отличие от звонка) — crossed-requests (I3) разрешается
// симметрично для обеих сторон без сравнения pubkey.

const ALICE = "alice-pubkey";
const BOB = "bob-pubkey";

function none(peer) {
	return { name: "NONE", peerPubkey: peer, resolvedAt: 0, greeting: null };
}
function withState(name, peer, extra = {}) {
	return { name, peerPubkey: peer, resolvedAt: 0, greeting: null, ...extra };
}
function names(commands) {
	return commands.map((c) => c.type);
}
function findCmd(commands, type) {
	return commands.find((c) => c.type === type);
}

// --- 1. Happy sender ---
test("happy sender: NONE -> USER_SEND_REQUEST -> OUTGOING_PENDING -> REMOTE_ACCEPT -> CONTACT", () => {
	let s = none(BOB);
	let r = reduce(s, { type: "USER_SEND_REQUEST", peer: BOB, greeting: "привет" });
	assert.equal(r.state.name, "OUTGOING_PENDING");
	assert.deepEqual(names(r.commands), ["PUBLISH_REQUEST", "UPSERT", "EMIT"]);
	assert.deepEqual(findCmd(r.commands, "PUBLISH_REQUEST"), { type: "PUBLISH_REQUEST", peer: BOB, greeting: "привет" });
	s = r.state;

	r = reduce(s, { type: "REMOTE_ACCEPT", peer: BOB, createdAt: 1000 });
	assert.equal(r.state.name, "CONTACT");
	assert.equal(r.state.resolvedAt, 1000);
	assert.deepEqual(names(r.commands), ["UPDATE_CONTACTS_LIST", "UPSERT", "LOG_JOURNAL", "EMIT"]);
	assert.deepEqual(findCmd(r.commands, "UPDATE_CONTACTS_LIST"), { type: "UPDATE_CONTACTS_LIST", peer: BOB, action: "add" });
});

// --- 2. Happy receiver ---
test("happy receiver: NONE -> REMOTE_REQUEST -> INCOMING_PENDING -> USER_ACCEPT -> CONTACT", () => {
	let s = none(ALICE);
	let r = reduce(s, { type: "REMOTE_REQUEST", peer: ALICE, greeting: "хай", createdAt: 500 });
	assert.equal(r.state.name, "INCOMING_PENDING");
	assert.equal(r.state.resolvedAt, 500, "resolvedAt = метка заявки: старые 3014/3005/3006 не сбросят входящую");
	assert.equal(r.state.greeting, "хай");
	s = r.state;

	r = reduce(s, { type: "USER_ACCEPT", peer: ALICE });
	assert.equal(r.state.name, "CONTACT");
	assert.deepEqual(names(r.commands), ["PUBLISH_ACCEPT", "UPDATE_CONTACTS_LIST", "UPSERT", "EMIT"]);
	assert.deepEqual(findCmd(r.commands, "PUBLISH_ACCEPT"), { type: "PUBLISH_ACCEPT", peer: ALICE });
});

// --- 3. Отказ, сторона отправителя ---
test("отказ (отправитель): OUTGOING_PENDING -> REMOTE_REJECT -> NONE, LOG_JOURNAL присутствует", () => {
	const s = withState("OUTGOING_PENDING", BOB, { resolvedAt: 0 });
	const r = reduce(s, { type: "REMOTE_REJECT", peer: BOB, createdAt: 2000 });
	assert.equal(r.state.name, "NONE");
	assert.ok(names(r.commands).includes("LOG_JOURNAL"));
	assert.ok(names(r.commands).includes("DELETE"));
});

// --- 4. Отказ, сторона получателя ---
test("отказ (получатель): INCOMING_PENDING -> USER_REJECT -> REJECTED_BY_ME, PUBLISH_REJECT", () => {
	const s = withState("INCOMING_PENDING", ALICE, { greeting: "хай" });
	const r = reduce(s, { type: "USER_REJECT", peer: ALICE });
	assert.equal(r.state.name, "REJECTED_BY_ME");
	assert.deepEqual(findCmd(r.commands, "PUBLISH_REJECT"), { type: "PUBLISH_REJECT", peer: ALICE });
});

// --- 5. Отмена ---
test("отмена (отправитель): OUTGOING_PENDING -> USER_CANCEL -> NONE, PUBLISH_CANCEL", () => {
	const s = withState("OUTGOING_PENDING", BOB);
	const r = reduce(s, { type: "USER_CANCEL", peer: BOB });
	assert.equal(r.state.name, "NONE");
	assert.deepEqual(findCmd(r.commands, "PUBLISH_CANCEL"), { type: "PUBLISH_CANCEL", peer: BOB });
});

test("отмена (получатель видит REMOTE_CANCEL свежий): INCOMING_PENDING -> NONE", () => {
	const s = withState("INCOMING_PENDING", ALICE, { resolvedAt: 0 });
	const r = reduce(s, { type: "REMOTE_CANCEL", peer: ALICE, createdAt: 100 });
	assert.equal(r.state.name, "NONE");
});

// --- 6. I1: redelivery старого REMOTE_ACCEPT ---
test("I1: CONTACT (resolvedAt=1000) + REMOTE_ACCEPT(createdAt=500, старее) -> состояние НЕ меняется, команды пустые", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	const r = reduce(s, { type: "REMOTE_ACCEPT", peer: BOB, createdAt: 500 });
	assert.deepEqual(r.state, s);
	assert.deepEqual(r.commands, []);
});

// --- 7. I1 (было I2-безусловный, правка 2026-09-28 — см. CONTACTS-FSM.md §1.1-довесок): ГЛАВНЫЙ регресс-тест бага пользователя ---
test("I1: CONTACT + REMOTE_REQUEST(createdAt <= resolvedAt, redelivery уже учтённой заявки) -> остаёмся CONTACT, никакой заявки не создаётся", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	const r = reduce(s, { type: "REMOTE_REQUEST", peer: BOB, greeting: "снова привет", createdAt: 1000 });
	assert.equal(r.state.name, "CONTACT", "уже принятый контакт НЕ должен снова попасть во входящие");
	assert.deepEqual(r.state, s);
	assert.deepEqual(r.commands, []);
});

// --- 7a: собеседник потерял состояние (разблокировка+заявка заново; переустановка; ...) ---
test("7a: CONTACT(resolvedAt=T) + REMOTE_REQUEST(createdAt > T) -> остаёмся CONTACT, автоматический PUBLISH_ACCEPT, resolvedAt продвинут", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	const r = reduce(s, { type: "REMOTE_REQUEST", peer: BOB, greeting: "мы разве не знакомы?", createdAt: 2000 });
	assert.equal(r.state.name, "CONTACT", "остаёмся CONTACT — это не новая входящая заявка, а автоответ");
	assert.equal(r.state.resolvedAt, 2000);
	assert.deepEqual(names(r.commands), ["PUBLISH_ACCEPT", "UPSERT"]);
	assert.deepEqual(findCmd(r.commands, "PUBLISH_ACCEPT"), { type: "PUBLISH_ACCEPT", peer: BOB });
	assert.deepEqual(findCmd(r.commands, "UPSERT"), { type: "UPSERT", peer: BOB, fields: { resolvedAt: 2000 } });
	assert.ok(!names(r.commands).includes("EMIT"), "видимое для UI состояние не меняется — EMIT не нужен");
});

// --- 7b: повтор ТОЙ ЖЕ новой заявки (следующий relogin) не даёт второго PUBLISH_ACCEPT ---
test("7b: 7a применена дважды подряд (redelivery на relogin) -> второй раз commands пустые, resolvedAt не откатывается", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	const first = reduce(s, { type: "REMOTE_REQUEST", peer: BOB, greeting: "мы разве не знакомы?", createdAt: 2000 });
	assert.deepEqual(names(first.commands), ["PUBLISH_ACCEPT", "UPSERT"]);

	const second = reduce(first.state, { type: "REMOTE_REQUEST", peer: BOB, greeting: "мы разве не знакомы?", createdAt: 2000 });
	assert.equal(second.state.name, "CONTACT");
	assert.equal(second.state.resolvedAt, 2000, "resolvedAt не откатывается и не дублируется");
	assert.deepEqual(second.commands, [], "тот же createdAt второй раз — I1-гейт гасит, PUBLISH_ACCEPT не повторяется");
});

// --- 7c: REMOTE_ACCEPT на CONTACT по-прежнему безусловный игнор (I2 для ACCEPT/REJECT/CANCEL не тронут 7a) ---
test("7c: CONTACT + REMOTE_ACCEPT(даже свежий createdAt) -> состояние и resolvedAt не меняются, команды пустые", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	const r = reduce(s, { type: "REMOTE_ACCEPT", peer: BOB, createdAt: 5000 });
	assert.deepEqual(r.state, s);
	assert.deepEqual(r.commands, []);
});

// --- 8. I2: sticky BLOCKED ---
test("I2: BLOCKED + REMOTE_REQUEST(любой createdAt, даже очень свежий) -> остаёмся BLOCKED", () => {
	const s = withState("BLOCKED", BOB, { resolvedAt: 1000 });
	const r = reduce(s, { type: "REMOTE_REQUEST", peer: BOB, greeting: "x", createdAt: 99999999999 });
	assert.deepEqual(r.state, s);
	assert.deepEqual(r.commands, []);
});

// --- 9. I3: crossed-requests ---
test("I3, crossed-requests: OUTGOING_PENDING + REMOTE_REQUEST(от того же peer) -> CONTACT напрямую, БЕЗ PUBLISH_ACCEPT", () => {
	const s = withState("OUTGOING_PENDING", BOB, { resolvedAt: 0 });
	const r = reduce(s, { type: "REMOTE_REQUEST", peer: BOB, greeting: "и я тебе писал!", createdAt: 3000 });
	assert.equal(r.state.name, "CONTACT");
	assert.equal(r.state.resolvedAt, 3000);
	assert.ok(!names(r.commands).includes("PUBLISH_ACCEPT"), "crossed-requests не требует явного accept — симметрично разрешается на обеих сторонах");
	assert.ok(names(r.commands).includes("UPDATE_CONTACTS_LIST"));
});

// --- 10. I4: send-while-incoming = accept ---
test("I4: INCOMING_PENDING + USER_SEND_REQUEST -> тот же результат, что USER_ACCEPT", () => {
	const s = withState("INCOMING_PENDING", ALICE, { greeting: "хай" });
	const viaSend = reduce(s, { type: "USER_SEND_REQUEST", peer: ALICE, greeting: "добавляю в контакты" });
	const viaAccept = reduce(s, { type: "USER_ACCEPT", peer: ALICE });
	assert.equal(viaSend.state.name, "CONTACT");
	assert.deepEqual(viaSend.state, viaAccept.state);
	assert.ok(names(viaSend.commands).includes("PUBLISH_ACCEPT"), "I4 публикует ACCEPT, не REQUEST — семантически это принятие");
});

// --- 11. I6: переоткрытие REJECTED_BY_ME ---
test("I6: REJECTED_BY_ME(resolvedAt=1000) + REMOTE_REQUEST(createdAt=2000, свежий) -> INCOMING_PENDING", () => {
	const s = withState("REJECTED_BY_ME", ALICE, { resolvedAt: 1000 });
	const r = reduce(s, { type: "REMOTE_REQUEST", peer: ALICE, greeting: "передумал?", createdAt: 2000 });
	assert.equal(r.state.name, "INCOMING_PENDING");
	assert.equal(r.state.greeting, "передумал?");
});

test("I6 обратный: REJECTED_BY_ME(resolvedAt=1000) + REMOTE_REQUEST(createdAt=500, старая) -> игнор, остаёмся REJECTED_BY_ME", () => {
	const s = withState("REJECTED_BY_ME", ALICE, { resolvedAt: 1000 });
	const r = reduce(s, { type: "REMOTE_REQUEST", peer: ALICE, greeting: "x", createdAt: 500 });
	assert.deepEqual(r.state, s);
	assert.deepEqual(r.commands, []);
});

// --- 12. I5: тотальность ---
test("I5: случайное неописанное событие в NONE -> без изменений", () => {
	const s = none(BOB);
	const r = reduce(s, { type: "СОВЕРШЕННО_СЛУЧАЙНОЕ_СОБЫТИЕ", peer: BOB });
	assert.deepEqual(r.state, s);
	assert.deepEqual(r.commands, []);
});

test("I5: REMOTE_ACCEPT в NONE (нет исходящей заявки) -> игнор", () => {
	const s = none(BOB);
	const r = reduce(s, { type: "REMOTE_ACCEPT", peer: BOB, createdAt: 100 });
	assert.deepEqual(r.state, s);
	assert.deepEqual(r.commands, []);
});

test("I5: REMOTE_ACCEPT/REJECT/CANCEL в CONTACT -> игнор (нет активной исходящей заявки)", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	for (const type of ["REMOTE_ACCEPT", "REMOTE_REJECT", "REMOTE_CANCEL"]) {
		const r = reduce(s, { type, peer: BOB, createdAt: 99999999999 });
		assert.deepEqual(r.state, s, `${type} не должен менять CONTACT`);
		assert.deepEqual(r.commands, []);
	}
});

// --- 13. Разблокировка ---
test("разблокировка: BLOCKED -> USER_UNBLOCK -> NONE", () => {
	const s = withState("BLOCKED", BOB, { resolvedAt: 1000 });
	const r = reduce(s, { type: "USER_UNBLOCK", peer: BOB });
	assert.equal(r.state.name, "NONE");
	assert.deepEqual(findCmd(r.commands, "UPDATE_MUTE_LIST"), { type: "UPDATE_MUTE_LIST", peer: BOB, action: "remove" });
});

// --- 14. Удаление контакта ---
test("удаление контакта: CONTACT -> USER_REMOVE_CONTACT -> NONE, resolvedAt обновлён", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	const r = reduce(s, { type: "USER_REMOVE_CONTACT", peer: BOB });
	assert.equal(r.state.name, "NONE");
	assert.ok(r.state.resolvedAt > 1000, "resolvedAt обязан обновиться (защита от немедленного redelivery-баунса)");
	assert.deepEqual(names(r.commands), ["UPDATE_CONTACTS_LIST", "UPSERT", "EMIT", "PUBLISH_REMOVED"]);
	assert.deepEqual(findCmd(r.commands, "UPDATE_CONTACTS_LIST"), { type: "UPDATE_CONTACTS_LIST", peer: BOB, action: "remove" });
	assert.deepEqual(findCmd(r.commands, "PUBLISH_REMOVED"), { type: "PUBLISH_REMOVED", peer: BOB });
});

test("REMOTE_REMOVED в CONTACT новее resolvedAt -> NONE без PUBLISH_REMOVED", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	const r = reduce(s, { type: "REMOTE_REMOVED", peer: BOB, createdAt: 1001 });
	assert.equal(r.state.name, "NONE");
	assert.equal(r.state.resolvedAt, 1001);
	assert.deepEqual(names(r.commands), ["UPDATE_CONTACTS_LIST", "UPSERT", "EMIT"]);
	assert.equal(findCmd(r.commands, "PUBLISH_REMOVED"), undefined);
	assert.equal(names(r.commands).includes("LOG_JOURNAL"), false);
});

test("REMOTE_REMOVED не новее resolvedAt оставляет CONTACT", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	for (const createdAt of [1000, 999]) {
		const r = reduce(s, { type: "REMOTE_REMOVED", peer: BOB, createdAt });
		assert.deepEqual(r.state, s, `createdAt ${createdAt} не должен выкидывать из контактов`);
		assert.deepEqual(r.commands, []);
	}
});

test("старый REMOTE_REMOVED не выкидывает контакт, добавленный заново с большим resolvedAt", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 5000 });
	const r = reduce(s, { type: "REMOTE_REMOVED", peer: BOB, createdAt: 1001 });
	assert.equal(r.state.name, "CONTACT");
	assert.deepEqual(r.commands, []);
});

test("REMOTE_REMOVED вне CONTACT запоминает resolvedAt, BLOCKED не покидает", () => {
	const blocked = withState("BLOCKED", BOB, { resolvedAt: 10 });
	const blockedResult = reduce(blocked, { type: "REMOTE_REMOVED", peer: BOB, createdAt: 999999 });
	assert.deepEqual(blockedResult.state, blocked, "BLOCKED липкий");
	assert.deepEqual(blockedResult.commands, []);

	const noneResult = reduce(withState("NONE", BOB, { resolvedAt: 10 }), { type: "REMOTE_REMOVED", peer: BOB, createdAt: 999999 });
	assert.equal(noneResult.state.name, "NONE");
	assert.equal(noneResult.state.resolvedAt, 999999);
	assert.deepEqual(names(noneResult.commands), ["UPSERT"]);
	assert.equal(findCmd(noneResult.commands, "PUBLISH_REMOVED"), undefined);
	assert.equal(findCmd(noneResult.commands, "LOG_JOURNAL"), undefined);

	for (const name of ["OUTGOING_PENDING", "INCOMING_PENDING"]) {
		const r = reduce(withState(name, BOB, { resolvedAt: 10 }), { type: "REMOTE_REMOVED", peer: BOB, createdAt: 999999 });
		assert.equal(r.state.name, "NONE", name);
		assert.equal(r.state.resolvedAt, 999999);
		assert.deepEqual(names(r.commands), ["UPSERT", "EMIT"]);
		assert.equal(findCmd(r.commands, "PUBLISH_REMOVED"), undefined);
	}

	const rejected = reduce(withState("REJECTED_BY_ME", BOB, { resolvedAt: 10 }), { type: "REMOTE_REMOVED", peer: BOB, createdAt: 999999 });
	assert.equal(rejected.state.name, "REJECTED_BY_ME");
	assert.equal(rejected.state.resolvedAt, 999999);
	assert.deepEqual(names(rejected.commands), ["UPSERT"]);

	for (const name of ["NONE", "OUTGOING_PENDING", "INCOMING_PENDING", "REJECTED_BY_ME"]) {
		const s = withState(name, BOB, { resolvedAt: 1000 });
		for (const createdAt of [1000, 999]) {
			const r = reduce(s, { type: "REMOTE_REMOVED", peer: BOB, createdAt });
			assert.deepEqual(r.state, s, `${name} createdAt ${createdAt}`);
			assert.deepEqual(r.commands, []);
		}
	}
});

test("NONE: более новый REMOTE_REMOVED не даёт старой заявке стать входящей", () => {
	let s = none(BOB);
	s = reduce(s, { type: "REMOTE_REMOVED", peer: BOB, createdAt: 5000 }).state;
	const stale = reduce(s, { type: "REMOTE_REQUEST", peer: BOB, createdAt: 100, greeting: "старая" });
	assert.equal(stale.state.name, "NONE");
	assert.equal(stale.state.resolvedAt, 5000);
	assert.deepEqual(stale.commands, []);
	const fresh = reduce(s, { type: "REMOTE_REQUEST", peer: BOB, createdAt: 5001, greeting: "новая" });
	assert.equal(fresh.state.name, "INCOMING_PENDING");
});

// --- Доп. переходы: USER_BLOCK из разных состояний ---
test("USER_BLOCK из NONE -> BLOCKED (блокировка постороннего без предыстории — реальный сценарий из старого blockContactAction)", () => {
	const s = none(BOB);
	const r = reduce(s, { type: "USER_BLOCK", peer: BOB });
	assert.equal(r.state.name, "BLOCKED");
	assert.ok(names(r.commands).includes("UPDATE_MUTE_LIST"));
});

test("USER_BLOCK из OUTGOING_PENDING -> BLOCKED, PUBLISH_CANCEL (вежливо отозвать заявку)", () => {
	const s = withState("OUTGOING_PENDING", BOB);
	const r = reduce(s, { type: "USER_BLOCK", peer: BOB });
	assert.equal(r.state.name, "BLOCKED");
	assert.ok(names(r.commands).includes("PUBLISH_CANCEL"));
	assert.ok(names(r.commands).includes("UPDATE_MUTE_LIST"));
});

test("USER_BLOCK из INCOMING_PENDING -> BLOCKED", () => {
	const s = withState("INCOMING_PENDING", ALICE, { greeting: "x" });
	const r = reduce(s, { type: "USER_BLOCK", peer: ALICE });
	assert.equal(r.state.name, "BLOCKED");
});

test("USER_BLOCK из CONTACT -> BLOCKED, УБИРАЕТ из контактов И добавляет в мьют", () => {
	const s = withState("CONTACT", BOB, { resolvedAt: 1000 });
	const r = reduce(s, { type: "USER_BLOCK", peer: BOB });
	assert.equal(r.state.name, "BLOCKED");
	assert.deepEqual(findCmd(r.commands, "UPDATE_CONTACTS_LIST"), { type: "UPDATE_CONTACTS_LIST", peer: BOB, action: "remove" });
	assert.deepEqual(findCmd(r.commands, "UPDATE_MUTE_LIST"), { type: "UPDATE_MUTE_LIST", peer: BOB, action: "add" });
});

test("USER_BLOCK из REJECTED_BY_ME -> BLOCKED", () => {
	const s = withState("REJECTED_BY_ME", ALICE, { resolvedAt: 500 });
	const r = reduce(s, { type: "USER_BLOCK", peer: ALICE });
	assert.equal(r.state.name, "BLOCKED");
});

test("USER_SEND_REQUEST из REJECTED_BY_ME -> OUTGOING_PENDING (независимое действие — я решил написать тому, кто отклонил мою заявку)", () => {
	const s = withState("REJECTED_BY_ME", ALICE, { resolvedAt: 500 });
	const r = reduce(s, { type: "USER_SEND_REQUEST", peer: ALICE, greeting: "привет!" });
	assert.equal(r.state.name, "OUTGOING_PENDING");
	assert.deepEqual(findCmd(r.commands, "PUBLISH_REQUEST"), { type: "PUBLISH_REQUEST", peer: ALICE, greeting: "привет!" });
});

// --- Форма команд (без двусмысленности для воркера) ---
test("форма команд: EMIT несёт peer и stateName", () => {
	const s = none(BOB);
	const r = reduce(s, { type: "USER_SEND_REQUEST", peer: BOB, greeting: "x" });
	assert.deepEqual(findCmd(r.commands, "EMIT"), { type: "EMIT", peer: BOB, stateName: "OUTGOING_PENDING" });
});

test("форма команд: LOG_JOURNAL несёт entry с peer и message", () => {
	const s = withState("OUTGOING_PENDING", BOB);
	const r = reduce(s, { type: "REMOTE_ACCEPT", peer: BOB, createdAt: 1000 });
	const logCmd = findCmd(r.commands, "LOG_JOURNAL");
	assert.ok(logCmd, "LOG_JOURNAL обязан присутствовать при разрешении заявки принятием");
	assert.equal(logCmd.entry.peer, BOB);
	assert.equal(typeof logCmd.entry.message, "string");
});

// --- reconcileList (§1.6 — синхронизация между СВОИМИ устройствами) ---

test("reconcileList: новый CONTACT с другого устройства (peer появился в списке, локально NONE)", () => {
	const relationships = new Map();
	const r = reconcileList(relationships, "contacts", new Set([BOB]), 5000);
	assert.equal(r.relationships.get(BOB).name, "CONTACT");
	assert.equal(r.relationships.get(BOB).resolvedAt, 5000);
	assert.ok(r.commands.some((c) => c.type === "UPSERT" && c.peer === BOB));
});

test("reconcileList: контакт удалён с другого устройства (peer пропал из списка)", () => {
	const relationships = new Map([[BOB, withState("CONTACT", BOB, { resolvedAt: 1000 })]]);
	const r = reconcileList(relationships, "contacts", new Set(), 2000);
	assert.equal(r.relationships.get(BOB).name, "NONE");
});

test("reconcileList, I1 против отката: локальное решение НОВЕЕ списка -> не откатываем", () => {
	const relationships = new Map([[BOB, withState("CONTACT", BOB, { resolvedAt: 5000 })]]);
	const r = reconcileList(relationships, "contacts", new Set(), 1000); // список старее
	assert.equal(r.relationships.get(BOB).name, "CONTACT", "список старее локального решения — не откатываем");
});

test("reconcileList не трогает peer'ов, не относящихся к этому listKind", () => {
	const relationships = new Map([
		[ALICE, withState("BLOCKED", ALICE, { resolvedAt: 1000 })],
		[BOB, withState("OUTGOING_PENDING", BOB)],
	]);
	const r = reconcileList(relationships, "contacts", new Set(["someone-else"]), 5000);
	assert.deepEqual(r.relationships.get(ALICE), relationships.get(ALICE), "BLOCKED (другой listKind) не тронут");
	assert.deepEqual(r.relationships.get(BOB), relationships.get(BOB), "OUTGOING_PENDING (не sticky-состояние этого listKind) не тронут");
});

test("reconcileList: mute-список (BLOCKED) работает симметрично contacts", () => {
	const relationships = new Map();
	const r = reconcileList(relationships, "mute", new Set([BOB]), 3000);
	assert.equal(r.relationships.get(BOB).name, "BLOCKED");
});

// Этап 74 — найдено живой проверкой (мультиустройственная сессия, не домысел):
// ветка УДАЛЕНИЯ уже защищена I1 (тест выше, "против отката"), но ветка
// ДОБАВЛЕНИЯ — нет. С появлением живой подписки на kind:3/10000 (не только
// разового bootstrap-скана, где всегда применяется ЕДИНСТВЕННЫЙ pickLatest-
// результат) редоставка/переупорядочивание live-событий стало реальным
// сценарием — старый снимок списка, доставленный ПОСЛЕ более свежего локального
// решения (например, USER_REMOVE_CONTACT), мог бы вернуть уже удалённого peer'а.
test("reconcileList, ДОБАВЛЕНИЕ против отката: локальное решение НОВЕЕ списка -> старый список не возвращает уже удалённого peer'а", () => {
	const relationships = new Map([[BOB, withState("NONE", BOB, { resolvedAt: 6000 })]]);
	const r = reconcileList(relationships, "contacts", new Set([BOB]), 1000); // старый список, BOB ещё в нём
	assert.equal(r.relationships.get(BOB).name, "NONE", "старая версия списка не должна вернуть уже удалённого контакта");
});

test("reconcileList, ДОБАВЛЕНИЕ: список НОВЕЕ локального решения -> добавляет как обычно", () => {
	const relationships = new Map([[BOB, withState("NONE", BOB, { resolvedAt: 1000 })]]);
	const r = reconcileList(relationships, "contacts", new Set([BOB]), 6000); // список новее
	assert.equal(r.relationships.get(BOB).name, "CONTACT");
	assert.equal(r.relationships.get(BOB).resolvedAt, 6000);
});

// --- Адверсарно: reduce не мутирует замороженный вход ---
test("адверсарно: reduce не мутирует замороженный peerState", () => {
	const scenarios = [
		[Object.freeze(none(BOB)), { type: "USER_SEND_REQUEST", peer: BOB, greeting: "x" }],
		[Object.freeze(withState("OUTGOING_PENDING", BOB)), { type: "REMOTE_ACCEPT", peer: BOB, createdAt: 100 }],
		[Object.freeze(withState("CONTACT", BOB, { resolvedAt: 1000 })), { type: "REMOTE_REQUEST", peer: BOB, greeting: "x", createdAt: 99999 }],
		[Object.freeze(none(BOB)), { type: "МУСОР" }],
	];
	for (const [s, event] of scenarios) {
		assert.doesNotThrow(() => reduce(s, event));
	}
});

// --- Регресс: «удалённый контакт воскресает при перезапуске» ---
test("I1 в NONE: после удаления контакта старая (историческая) заявка того же человека игнорируется", () => {
	const contact = { name: "CONTACT", peerPubkey: BOB, resolvedAt: 1000, greeting: null };
	const removed = reduce(contact, { type: "USER_REMOVE_CONTACT", peer: BOB }).state;
	assert.equal(removed.name, "NONE");
	assert.ok(removed.resolvedAt > 0);
	// relay передоставил заявку, отправленную ДО удаления
	const r = reduce(removed, { type: "REMOTE_REQUEST", peer: BOB, greeting: "привет", createdAt: 900 });
	assert.equal(r.state.name, "NONE");
	assert.deepEqual(r.commands, []);
	// ровно в момент удаления — тоже старая
	const same = reduce(removed, { type: "REMOTE_REQUEST", peer: BOB, greeting: "", createdAt: removed.resolvedAt });
	assert.equal(same.state.name, "NONE");
	assert.deepEqual(same.commands, []);
});

test("I1 в NONE: СВЕЖАЯ заявка после удаления проходит (человек имеет право постучаться снова)", () => {
	const removed = { name: "NONE", peerPubkey: BOB, resolvedAt: 1000, greeting: null };
	const r = reduce(removed, { type: "REMOTE_REQUEST", peer: BOB, greeting: "это снова я", createdAt: 1001 });
	assert.equal(r.state.name, "INCOMING_PENDING");
	assert.ok(r.commands.some((c) => c.type === "EMIT"));
});

test("NONE без истории (resolvedAt = 0): первая заявка проходит как раньше", () => {
	const r = reduce({ name: "NONE", peerPubkey: BOB, resolvedAt: 0, greeting: null }, { type: "REMOTE_REQUEST", peer: BOB, greeting: "", createdAt: 5 });
	assert.equal(r.state.name, "INCOMING_PENDING");
});

test("P5: два reduce одного USER_SEND_REQUEST с now совпадают", () => {
	const event = { type: "USER_SEND_REQUEST", peer: BOB, greeting: "привет", now: 1_700_000_000 };
	const a = reduce(none(BOB), event);
	const b = reduce(none(BOB), event);
	assert.equal(a.state.sentAt, 1_700_000_000);
	assert.deepEqual(a, b);
	assert.equal(findCmd(a.commands, "LOG_JOURNAL"), undefined);
});
