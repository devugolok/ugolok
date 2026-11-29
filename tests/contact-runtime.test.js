import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { unwrap as nip59Unwrap, wrap as nip59Wrap } from "../src/core/crypto/nip59.js";
import { createContactRuntime, migrateLegacyContactTables, SelfContactRequestError } from "../src/domain/contacts/contact-runtime.js";
import { CONTACT_REQUEST_KIND, CONTACT_ACCEPTED_KIND, CONTACT_REJECTED_KIND, ACQUAINT_CANCELLED_KIND, CONTACT_REMOVED_KIND, buildContactRequestRumor, buildContactAcceptedRumor, buildContactRemovedRumor } from "../src/domain/contacts/requests.js";
import { parseContactListEvent, parseMuteListEvent, buildContactListEvent } from "../src/domain/contacts/contacts.js";
import { toEncryptedRow, fromEncryptedRow } from "../src/core/store/encrypted-table.js";
import { CONTACT_REQUESTS_PLAINTEXT_FIELDS } from "../src/core/store/table-fields.js";

const OWNER_PRIV = new Uint8Array(32).fill(5);
const OWNER_PUBKEY = bytesToHex(getPublicKey(OWNER_PRIV));
const BOB_PRIV = new Uint8Array(32).fill(7);
const BOB_PUBKEY = bytesToHex(getPublicKey(BOB_PRIV));
const ALICE_PRIV = new Uint8Array(32).fill(9);
const ALICE_PUBKEY = bytesToHex(getPublicKey(ALICE_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await db.table("contacts").clear();
	await db.table("blockedContacts").clear();
	await db.table("contactRequests").clear();
	await db.table("contactRelationships").clear();
});

after(() => {
	db.close();
});

function collectingPublish(sink) {
	return async (event) => {
		sink.push(event);
		return { ok: true };
	};
}

function findGiftWrapOfKind(events, kind, unwrapPrivKey) {
	for (const event of events) {
		if (event.kind !== 1059) continue;
		try {
			const rumor = nip59Unwrap(event, unwrapPrivKey);
			if (rumor.kind === kind) return rumor;
		} catch {
			continue;
		}
	}
	return null;
}

async function readRelationship(owner, peer) {
	const row = await db.table("contactRelationships").get([owner, peer]);
	if (!row) return null;
	return fromEncryptedRow(row, DB_KEY);
}

function incomingRequestRumor(senderPriv, ownerPubkey, greeting, createdAt) {
	const rumorTemplate = buildContactRequestRumor(greeting);
	const giftWrap = nip59Wrap(rumorTemplate, senderPriv, ownerPubkey);
	const rumor = nip59Unwrap(giftWrap, OWNER_PRIV);
	if (createdAt !== undefined) rumor.created_at = createdAt;
	return rumor;
}

function incomingAcceptRumor(senderPriv, ownerPubkey, createdAt) {
	const giftWrap = nip59Wrap(buildContactAcceptedRumor(createdAt), senderPriv, ownerPubkey);
	return nip59Unwrap(giftWrap, OWNER_PRIV);
}

function makeRuntime(extra = {}) {
	const published = [];
	const journal = [];
	const stateChanges = [];
	const runtime = createContactRuntime({
		ownerPubkey: OWNER_PUBKEY,
		privKey: OWNER_PRIV,
		dbKey: DB_KEY,
		publish: collectingPublish(published),
		onStateChange: (peer, stateName) => stateChanges.push({ peer, stateName }),
		onJournal: (entry) => journal.push(entry),
		...extra,
	});
	return { runtime, published, journal, stateChanges };
}

// --- sendRequest ---
test("sendRequest: публикует gift-wrapped CONTACT_REQUEST_KIND, персистит OUTGOING_PENDING", async () => {
	const { runtime, published, stateChanges } = makeRuntime();
	await runtime.load();
	await runtime.sendRequest(BOB_PUBKEY, "привет");

	const rumor = findGiftWrapOfKind(published, CONTACT_REQUEST_KIND, BOB_PRIV);
	assert.ok(rumor, "должен быть отправлен gift-wrap с CONTACT_REQUEST_KIND");
	assert.equal(rumor.content, "привет");

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "OUTGOING_PENDING");
	assert.ok(stateChanges.some((c) => c.peer === BOB_PUBKEY && c.stateName === "OUTGOING_PENDING"));
});

// Живой фидбек пользователя — заявка самому себе реально уходила и реально
// "приходила" (kukusya мог добавиться к kukusya). sendRequest — единственная
// точка входа для ЛЮБОГО вызывающего (discovery.jsx/contacts.jsx), поэтому
// гейт стоит здесь, не в UI.
test("sendRequest: себе самому — SelfContactRequestError, ничего не публикуется и не персистится", async () => {
	const { runtime, published, stateChanges } = makeRuntime();
	await runtime.load();
	await assert.rejects(async () => runtime.sendRequest(OWNER_PUBKEY, "привет"), SelfContactRequestError);

	assert.equal(published.length, 0, "gift-wrap не должен был уйти на relay");
	assert.equal(stateChanges.length, 0, "состояние не должно было измениться");
	const row = await readRelationship(OWNER_PUBKEY, OWNER_PUBKEY);
	assert.equal(row, null, "запись отношения с самим собой не должна была появиться");
});

// --- handleIncomingRumor: REMOTE_REQUEST ---
test("handleIncomingRumor: CONTACT_REQUEST_KIND -> INCOMING_PENDING, greeting сохранён", async () => {
	const { runtime } = makeRuntime();
	await runtime.load();

	const rumorTemplate = buildContactRequestRumor("хочу дружить");
	const giftWrap = nip59Wrap(rumorTemplate, BOB_PRIV, OWNER_PUBKEY);
	const rumor = nip59Unwrap(giftWrap, OWNER_PRIV);

	await runtime.handleIncomingRumor(rumor);

	const state = runtime.getPeerState(BOB_PUBKEY);
	assert.equal(state.name, "INCOMING_PENDING");
	assert.equal(state.greeting, "хочу дружить");

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "INCOMING_PENDING");
	assert.equal(row.greeting, "хочу дружить");
});

// --- accept ---
test("accept: публикует PUBLISH_ACCEPT rumor И обновлённый kind-3 (с добавленным peer), персистит CONTACT", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);

	const acceptRumor = findGiftWrapOfKind(published, CONTACT_ACCEPTED_KIND, BOB_PRIV);
	assert.ok(acceptRumor, "PUBLISH_ACCEPT должен уйти адресату");

	const contactListEvent = published.find((e) => e.kind === 3);
	assert.ok(contactListEvent, "UPDATE_CONTACTS_LIST должен опубликовать kind-3");
	assert.deepEqual(parseContactListEvent(contactListEvent), [BOB_PUBKEY]);

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "CONTACT");
});

test("accept: таймаут kind-3 не откатывает контакт и кладёт список в outbox", async () => {
	await db.table("outbox").clear();
	const published = [];
	const runtime = createContactRuntime({
		ownerPubkey: OWNER_PUBKEY,
		privKey: OWNER_PRIV,
		dbKey: DB_KEY,
		publish: async (event) => {
			published.push(event);
			if (event.kind === 3) throw new Error("publisher: таймаут ожидания OK");
			return { ok: true };
		},
		onStateChange: () => {},
		onJournal: () => {},
	});
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "CONTACT");
	const pending = await db.table("outbox").toArray();
	assert.equal(pending.length, 1);
	const stored = fromEncryptedRow(pending[0], DB_KEY);
	assert.equal(stored.event.kind, 3);
	assert.deepEqual(parseContactListEvent(stored.event), [BOB_PUBKEY]);
	assert.ok(published.some((event) => event.kind === 3));
});

test("REMOTE_ACCEPT: таймаут kind-3 всё равно пишет контакт на экран и в outbox", async () => {
	await db.table("outbox").clear();
	const stateChanges = [];
	const runtime = createContactRuntime({
		ownerPubkey: OWNER_PUBKEY,
		privKey: OWNER_PRIV,
		dbKey: DB_KEY,
		publish: async (event) => {
			if (event.kind === 3) throw new Error("publisher: таймаут ожидания OK");
			return { ok: true };
		},
		onStateChange: (peer, stateName) => stateChanges.push({ peer, stateName }),
		onJournal: () => {},
	});
	await runtime.load();
	await runtime.sendRequest(BOB_PUBKEY, "привет");
	await runtime.handleIncomingRumor(incomingAcceptRumor(BOB_PRIV, OWNER_PUBKEY, Math.floor(Date.now() / 1000) + 5));

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "CONTACT");
	assert.ok(stateChanges.some((change) => change.peer === BOB_PUBKEY && change.stateName === "CONTACT"));
	const pending = await db.table("outbox").toArray();
	assert.equal(pending.length, 1);
	const stored = fromEncryptedRow(pending[0], DB_KEY);
	assert.equal(stored.event.kind, 3);
	assert.ok(parseContactListEvent(stored.event).includes(BOB_PUBKEY));
});

test("sendRequest: таймаут публикации не откатывает заявку и кладёт wrap в outbox", async () => {
	await db.table("outbox").clear();
	const runtime = createContactRuntime({
		ownerPubkey: OWNER_PUBKEY,
		privKey: OWNER_PRIV,
		dbKey: DB_KEY,
		publish: async () => {
			throw new Error("publisher: таймаут ожидания OK");
		},
		onStateChange: () => {},
		onJournal: () => {},
	});
	await runtime.load();
	await runtime.sendRequest(BOB_PUBKEY, "привет");

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "OUTGOING_PENDING");
	const pending = await db.table("outbox").toArray();
	assert.equal(pending.length, 1);
	assert.equal(fromEncryptedRow(pending[0], DB_KEY).event.kind, 1059);
});

test("notePeerContactList: kind 3 собеседника не старше заявки закрывает её как согласие", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.sendRequest(BOB_PUBKEY, "привет");
	const before = published.length;
	const listed = buildContactListEvent(BOB_PRIV, [OWNER_PUBKEY], Math.floor(Date.now() / 1000) + 5);
	assert.equal(await runtime.notePeerContactList(listed), true);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "CONTACT");
	assert.ok(published.slice(before).some((event) => event.kind === 3));
});

test("notePeerContactList: список старше заявки, чужой список и блокировка контакт не создают", async () => {
	const { runtime } = makeRuntime();
	await runtime.load();
	await runtime.sendRequest(BOB_PUBKEY, "привет");
	const stale = buildContactListEvent(BOB_PRIV, [OWNER_PUBKEY], 1000);
	assert.equal(await runtime.notePeerContactList(stale), false);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "OUTGOING_PENDING");

	const withoutMe = buildContactListEvent(BOB_PRIV, [ALICE_PUBKEY], Math.floor(Date.now() / 1000) + 5);
	assert.equal(await runtime.notePeerContactList(withoutMe), false);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "OUTGOING_PENDING");

	await runtime.block(ALICE_PUBKEY);
	const listsBlocked = buildContactListEvent(ALICE_PRIV, [OWNER_PUBKEY], Math.floor(Date.now() / 1000) + 5);
	assert.equal(await runtime.notePeerContactList(listsBlocked), false);
	assert.equal(runtime.getPeerState(ALICE_PUBKEY).name, "BLOCKED");
});

// --- reject ---
test("reject: публикует CONTACT_REJECTED_KIND, персистит REJECTED_BY_ME", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.reject(BOB_PUBKEY);

	const rejectRumor = findGiftWrapOfKind(published, CONTACT_REJECTED_KIND, BOB_PRIV);
	assert.ok(rejectRumor, "PUBLISH_REJECT должен уйти адресату (раньше такого сигнала не существовало вовсе)");

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "REJECTED_BY_ME");
});

// --- cancel ---
test("cancel: OUTGOING_PENDING -> публикует ACQUAINT_CANCELLED_KIND, персистит NONE", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.sendRequest(BOB_PUBKEY, "привет");
	await runtime.cancel(BOB_PUBKEY);

	const cancelRumor = findGiftWrapOfKind(published, ACQUAINT_CANCELLED_KIND, BOB_PRIV);
	assert.ok(cancelRumor);

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "NONE");
});

// --- block/unblock ---
test("block: из CONTACT -> публикует kind-3 (без peer) И kind-10000 (с peer), персистит BLOCKED", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);
	published.length = 0; // сброс — интересует только результат block()

	await runtime.block(BOB_PUBKEY);

	const contactListEvent = published.find((e) => e.kind === 3);
	assert.deepEqual(parseContactListEvent(contactListEvent), [], "peer убран из кontacts-списка");
	const muteListEvent = published.find((e) => e.kind === 10000);
	assert.deepEqual(parseMuteListEvent(muteListEvent, OWNER_PRIV), [BOB_PUBKEY], "peer добавлен в mute-список");

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "BLOCKED");
});

test("unblock: BLOCKED -> публикует kind-10000 без peer, персистит NONE", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.block(BOB_PUBKEY);
	published.length = 0;

	await runtime.unblock(BOB_PUBKEY);

	const muteListEvent = published.find((e) => e.kind === 10000);
	assert.deepEqual(parseMuteListEvent(muteListEvent, OWNER_PRIV), []);
	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "NONE");
});

// --- removeContact ---
test("removeContact: CONTACT -> публикует kind-3 без peer, персистит NONE", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);
	published.length = 0;

	await runtime.removeContact(BOB_PUBKEY);

	const contactListEvent = published.find((e) => e.kind === 3);
	assert.deepEqual(parseContactListEvent(contactListEvent), []);
	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "NONE");
});

test("removeContact: публикует gift wrap 3014 с created_at >= floor(now)+1", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);
	published.length = 0;

	const floorBefore = Math.floor(Date.now() / 1000);
	await runtime.removeContact(BOB_PUBKEY);

	const rumor = findGiftWrapOfKind(published, CONTACT_REMOVED_KIND, BOB_PRIV);
	assert.ok(rumor, "удаление сообщает собеседнику rumor 3014");
	assert.ok(rumor.created_at >= floorBefore + 1, "created_at строго новее секунды USER_ACCEPT");
	assert.equal(rumor.content, "");
});

test("removeContact: publish не ok или бросает — wrap в outbox, локальный NONE не откатывается", async () => {
	for (const mode of ["not-ok", "throw"]) {
		await db.table("contactRelationships").clear();
		await db.table("outbox").clear();
		const published = [];
		let arm = false;
		const runtime = createContactRuntime({
			ownerPubkey: OWNER_PUBKEY,
			privKey: OWNER_PRIV,
			dbKey: DB_KEY,
			publish: async (event) => {
				published.push(event);
				if (arm && event.kind === 1059) {
					if (mode === "throw") throw new Error("relay down");
					return { ok: false };
				}
				return { ok: true };
			},
		});
		await runtime.load();
		await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
		await runtime.accept(BOB_PUBKEY);
		published.length = 0;
		arm = true;

		await runtime.removeContact(BOB_PUBKEY);

		const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
		assert.equal(row.state, "NONE", mode);
		const pending = await db.table("outbox").where("status").equals("pending").toArray();
		assert.equal(pending.length, 1, mode);
		const stored = fromEncryptedRow(pending[0], DB_KEY);
		assert.equal(stored.event.kind, 1059, mode);
		const rumor = nip59Unwrap(stored.event, BOB_PRIV);
		assert.equal(rumor.kind, CONTACT_REMOVED_KIND, mode);
	}
});

test("входящий 3014 снимает контакт без ответного rumor; старый 3014 после новой дружбы не снимает", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);
	const wraps = () => published.filter((e) => e.kind === 1059).length;
	const before = wraps();
	const removedAt = runtime.getPeerState(BOB_PUBKEY).resolvedAt + 1;

	const removed = incomingRemovedRumor(BOB_PRIV, removedAt);
	await runtime.handleIncomingRumor(removed);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "NONE");
	assert.equal(runtime.getPeerState(BOB_PUBKEY).resolvedAt, removedAt);
	assert.equal(wraps(), before, "REMOTE_REMOVED не публикует ответный 3014");

	await runtime.handleIncomingRumor(removed);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "NONE");

	// Заявка новее удаления, даже если стенная секунда ещё не ушла вперёд.
	// Принятие не откатывает resolvedAt ниже 3014, повтор того же rumor не новее.
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "снова", removedAt + 1));
	await runtime.accept(BOB_PUBKEY);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "CONTACT");
	assert.ok(runtime.getPeerState(BOB_PUBKEY).resolvedAt >= removedAt);
	await runtime.handleIncomingRumor(removed);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "CONTACT", "старый 3014 не выкидывает более новый контакт");
});

test("свежая база: 3014 раньше старой заявки не воскрешает входящие и не превращает новую заявку в согласие", async () => {
	const published = [];
	const first = createContactRuntime({
		ownerPubkey: OWNER_PUBKEY,
		privKey: OWNER_PRIV,
		dbKey: DB_KEY,
		publish: collectingPublish(published),
	});
	await first.load();
	await first.handleIncomingRumor(incomingRemovedRumor(BOB_PRIV, 5000));
	assert.equal(first.getPeerState(BOB_PUBKEY).name, "NONE");
	assert.equal(first.getPeerState(BOB_PUBKEY).resolvedAt, 5000);

	const restarted = createContactRuntime({
		ownerPubkey: OWNER_PUBKEY,
		privKey: OWNER_PRIV,
		dbKey: DB_KEY,
		publish: collectingPublish(published),
	});
	await restarted.load();
	assert.equal(restarted.getPeerState(BOB_PUBKEY).resolvedAt, 5000, "штамп удаления переживает перезапуск");
	await restarted.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "старая", 100));
	assert.equal(restarted.getPeerState(BOB_PUBKEY).name, "NONE");

	published.length = 0;
	await restarted.sendRequest(BOB_PUBKEY, "заново");
	assert.equal(restarted.getPeerState(BOB_PUBKEY).name, "OUTGOING_PENDING");
	assert.ok(findGiftWrapOfKind(published, CONTACT_REQUEST_KIND, BOB_PRIV), "уходит заявка, не согласие");
	assert.equal(findGiftWrapOfKind(published, CONTACT_ACCEPTED_KIND, BOB_PRIV), null);
});

test("повторная заявка в ту же секунду, что и 3014, строго новее удаления", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);
	published.length = 0;

	await runtime.removeContact(BOB_PUBKEY);
	await runtime.sendRequest(BOB_PUBKEY, "ещё раз");

	const rumors = [];
	for (const event of published) {
		if (event.kind !== 1059) continue;
		rumors.push(nip59Unwrap(event, BOB_PRIV));
	}
	const removed = rumors.find((rumor) => rumor.kind === CONTACT_REMOVED_KIND);
	const request = rumors.find((rumor) => rumor.kind === CONTACT_REQUEST_KIND);
	assert.ok(removed, "удаление ушло rumor 3014");
	assert.ok(request, "новая заявка ушла сразу, без ожидания следующей секунды");
	assert.ok(request.created_at > removed.created_at);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "OUTGOING_PENDING");
});

function incomingRemovedRumor(senderPriv, createdAt) {
	const giftWrap = nip59Wrap(buildContactRemovedRumor(createdAt), senderPriv, OWNER_PUBKEY);
	const rumor = nip59Unwrap(giftWrap, OWNER_PRIV);
	rumor.created_at = createdAt;
	return rumor;
}

// --- I2, ГЛАВНЫЙ регресс-тест бага пользователя, теперь на уровне runtime ---
test("I1 (регресс, runtime): CONTACT + redelivery ТОЙ ЖЕ (старой) входящей заявки -> остаётся CONTACT, НЕ создаёт дубликат во входящих, ничего не публикует", async () => {
	const { runtime, journal, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);
	const publishedCountAfterAccept = published.length;

	// та же заявка (createdAt=100) "передоставлена" relay повторно — redelivery,
	// не новое рукопожатие: createdAt <= resolvedAt (resolvedAt проставлен accept()).
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "снова привет", 100));

	const state = runtime.getPeerState(BOB_PUBKEY);
	assert.equal(state.name, "CONTACT", "уже принятый контакт не должен снова попасть во входящие — это и есть найденный пользователем баг");
	assert.equal(published.length, publishedCountAfterAccept, "redelivery старой заявки ничего не публикует повторно");
	assert.equal(
		journal.length,
		1,
		"единственная запись — от ПЕРВОГО REMOTE_REQUEST (категория newRequest); USER_ACCEPT не порождает LOG_JOURNAL по дизайну, а redelivery — тем более",
	);
	assert.equal(journal[0].category, "newRequest");
});

// --- 7a/7b (правка 2026-09-28, CONTACTS-FSM.md §1.1-довесок): собеседник потерял
// состояние (разблокировка+заявка заново; переустановка; ...) — автоответ на
// уровне runtime, не только чистого reduce().
test("7a (регресс, runtime): CONTACT + ГЕНУИННО НОВЫЙ входящий REMOTE_REQUEST (createdAt позже resolvedAt) -> автоматически публикует CONTACT_ACCEPTED_KIND, остаётся CONTACT", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);
	const resolvedAtAfterAccept = (await readRelationship(OWNER_PUBKEY, BOB_PUBKEY)).resolvedAt;

	// Bob прислал заявку ПОЗЖЕ, чем я его принял(а), — либо он потерял состояние
	// (переустановка/восстановление по мнемонике), либо это моя же разблокировка
	// без сброса состояния у него (FSM не различает и не обязана).
	const freshCreatedAt = resolvedAtAfterAccept + 1000;
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "мы разве не знакомы?", freshCreatedAt));

	const state = runtime.getPeerState(BOB_PUBKEY);
	assert.equal(state.name, "CONTACT", "не превращается в новую входящую заявку — тихий автоответ");
	const acceptRumor = findGiftWrapOfKind(published, CONTACT_ACCEPTED_KIND, BOB_PRIV);
	assert.ok(acceptRumor, "должен быть автоматически отправлен CONTACT_ACCEPTED_KIND в ответ Бобу");
	const persisted = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(persisted.resolvedAt, freshCreatedAt, "resolvedAt продвинут вперёд — защита от повторного accept на следующий relogin");
});

test("7b (регресс, runtime): redelivery ТОЙ ЖЕ новой заявки (следующий relogin) -> второй PUBLISH_ACCEPT НЕ отправляется", async () => {
	const { runtime, published } = makeRuntime();
	await runtime.load();
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "x", 100));
	await runtime.accept(BOB_PUBKEY);

	const freshCreatedAt = 999999;
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "мы разве не знакомы?", freshCreatedAt));
	const acceptCountAfterFirst = published.filter((e) => e.kind === 1059).length;

	// giftWrapSubscriber в проекте не имеет since-фильтра, isNewEvent — in-memory,
	// не переживает reload (см. transport.js) — relay передоставит ЭТО ЖЕ событие
	// на следующем relogin. rumor.id в тесте меняется на каждый nip59Wrap (свежая
	// gift-wrap обёртка), но created_at ВНУТРИ него — тот же самый freshCreatedAt.
	await runtime.handleIncomingRumor(incomingRequestRumor(BOB_PRIV, OWNER_PUBKEY, "мы разве не знакомы?", freshCreatedAt));
	const acceptCountAfterSecond = published.filter((e) => e.kind === 1059).length;

	assert.equal(acceptCountAfterSecond, acceptCountAfterFirst, "тот же createdAt второй раз — I1-гейт в reduce() гасит, второй PUBLISH_ACCEPT не отправляется");
});

// --- I3, crossed-requests: LOG_JOURNAL должен реально дойти до onJournal ---
test("I3, crossed-requests: OUTGOING_PENDING + встречный REMOTE_REQUEST -> CONTACT, LOG_JOURNAL долетает до onJournal", async () => {
	const { runtime, journal, published } = makeRuntime();
	await runtime.load();
	await runtime.sendRequest(BOB_PUBKEY, "я первый");

	const rumorTemplate = buildContactRequestRumor("а я тебе тоже писал");
	const giftWrap = nip59Wrap(rumorTemplate, BOB_PRIV, OWNER_PUBKEY);
	const rumor = nip59Unwrap(giftWrap, OWNER_PRIV);
	rumor.created_at = 5000;
	await runtime.handleIncomingRumor(rumor);

	const state = runtime.getPeerState(BOB_PUBKEY);
	assert.equal(state.name, "CONTACT");
	assert.ok(journal.some((e) => e.peer === BOB_PUBKEY), "crossed-requests обязана долететь до Журнала");
	assert.ok(published.some((e) => e.kind === 3), "crossed-requests обязана обновить kind-3 (peer теперь в контактах)");
});

// --- reconcileContactList / reconcileMuteList ---
test("reconcileContactList: peer появляется в списке с другого устройства -> CONTACT локально", async () => {
	const { runtime, stateChanges } = makeRuntime();
	await runtime.load();

	await runtime.reconcileContactList(new Set([BOB_PUBKEY]), 5000);

	const state = runtime.getPeerState(BOB_PUBKEY);
	assert.equal(state.name, "CONTACT");
	assert.equal(state.resolvedAt, 5000);
	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "CONTACT");
	assert.ok(stateChanges.some((c) => c.peer === BOB_PUBKEY && c.stateName === "CONTACT"));
});

test("reconcileContactList: peer пропал из списка -> демотирован в NONE (если локальное resolvedAt не новее)", async () => {
	const { runtime } = makeRuntime();
	await runtime.load();
	await runtime.reconcileContactList(new Set([BOB_PUBKEY]), 1000);
	await runtime.reconcileContactList(new Set(), 2000);

	const state = runtime.getPeerState(BOB_PUBKEY);
	assert.equal(state.name, "NONE");
	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "NONE");
});

test("reconcileMuteList: peer появляется в mute-списке с другого устройства -> BLOCKED локально", async () => {
	const { runtime } = makeRuntime();
	await runtime.load();
	await runtime.reconcileMuteList(new Set([BOB_PUBKEY]), 3000);

	const state = runtime.getPeerState(BOB_PUBKEY);
	assert.equal(state.name, "BLOCKED");
});

// --- listPeersByState / getPeerState ---
test("listPeersByState: фильтрует Map по состоянию", async () => {
	const { runtime } = makeRuntime();
	await runtime.load();
	await runtime.sendRequest(BOB_PUBKEY, "x");
	await runtime.handleIncomingRumor(incomingRequestRumor(ALICE_PRIV, OWNER_PUBKEY, "y", 100));

	assert.equal(runtime.listPeersByState("OUTGOING_PENDING").length, 1);
	assert.equal(runtime.listPeersByState("INCOMING_PENDING").length, 1);
	assert.equal(runtime.listPeersByState("CONTACT").length, 0);
});

test("getPeerState: неизвестный peer -> null", async () => {
	const { runtime } = makeRuntime();
	await runtime.load();
	assert.equal(runtime.getPeerState(BOB_PUBKEY), null);
});

// --- Миграция legacy-таблиц ---
test("migrateLegacyContactTables: contacts/blockedContacts -> CONTACT/BLOCKED с resolvedAt=момент миграции", async () => {
	await db.table("contacts").put({ owner: OWNER_PUBKEY, pubkey: BOB_PUBKEY });
	await db.table("blockedContacts").put({ owner: OWNER_PUBKEY, pubkey: ALICE_PUBKEY });

	const before = Math.floor(Date.now() / 1000);
	await migrateLegacyContactTables(OWNER_PUBKEY, DB_KEY);

	const bobRow = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(bobRow.state, "CONTACT");
	assert.ok(bobRow.resolvedAt >= before);

	const aliceRow = await readRelationship(OWNER_PUBKEY, ALICE_PUBKEY);
	assert.equal(aliceRow.state, "BLOCKED");

	assert.equal((await db.table("contacts").where("owner").equals(OWNER_PUBKEY).toArray()).length, 0, "исходная таблица очищена после переноса");
	assert.equal((await db.table("blockedContacts").where("owner").equals(OWNER_PUBKEY).toArray()).length, 0);
});

test("migrateLegacyContactTables: contactRequests (зашифрована) -> INCOMING_PENDING, greeting расшифрован", async () => {
	await db.table("contactRequests").put(
		toEncryptedRow({ owner: OWNER_PUBKEY, senderPubkey: BOB_PUBKEY, greeting: "давно ждёт", createdAt: 42 }, CONTACT_REQUESTS_PLAINTEXT_FIELDS, DB_KEY),
	);

	await migrateLegacyContactTables(OWNER_PUBKEY, DB_KEY);

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "INCOMING_PENDING");
	assert.equal(row.greeting, "давно ждёт");
});

test("migrateLegacyContactTables: BLOCKED приоритетнее одновременной входящей заявки от того же peer", async () => {
	await db.table("blockedContacts").put({ owner: OWNER_PUBKEY, pubkey: BOB_PUBKEY });
	await db.table("contactRequests").put(
		toEncryptedRow({ owner: OWNER_PUBKEY, senderPubkey: BOB_PUBKEY, greeting: "пусти", createdAt: 1 }, CONTACT_REQUESTS_PLAINTEXT_FIELDS, DB_KEY),
	);

	await migrateLegacyContactTables(OWNER_PUBKEY, DB_KEY);

	const row = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);
	assert.equal(row.state, "BLOCKED", "блокировка не должна перезаписаться входящей заявкой при переносе");
});

test("migrateLegacyContactTables: идемпотентна — повторный вызов после успешного переноса ничего не меняет", async () => {
	await db.table("contacts").put({ owner: OWNER_PUBKEY, pubkey: BOB_PUBKEY });
	await migrateLegacyContactTables(OWNER_PUBKEY, DB_KEY);
	const firstRow = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);

	await migrateLegacyContactTables(OWNER_PUBKEY, DB_KEY);
	const secondRow = await readRelationship(OWNER_PUBKEY, BOB_PUBKEY);

	assert.deepEqual(secondRow, firstRow, "повторный перенос — no-op, исходные таблицы уже пусты");
});

test("load(): вызывает миграцию, затем читает contactRelationships в Map", async () => {
	await db.table("contacts").put({ owner: OWNER_PUBKEY, pubkey: BOB_PUBKEY });
	const { runtime } = makeRuntime();
	await runtime.load();

	const state = runtime.getPeerState(BOB_PUBKEY);
	assert.equal(state.name, "CONTACT");
});
