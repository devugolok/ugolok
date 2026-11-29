import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { loadChatWindow, loadChatChangesAfterSeq, markWindowLoaded, watchChatMessages } from "../src/core/sync/lazy-chat.js";
import { toEncryptedRow, fromEncryptedRow } from "../src/core/store/encrypted-table.js";
import { MESSAGES_PLAINTEXT_FIELDS, CHAT_SYNC_STATE_PLAINTEXT_FIELDS } from "../src/core/store/table-fields.js";
import { buildDeletionText } from "../src/domain/messaging/deletions.js";
import { buildEditText } from "../src/domain/messaging/edits.js";
import { buildCursorText } from "../src/domain/messaging/peer-cursors.js";
import { buildReactionText } from "../src/domain/messaging/reactions.js";

const BOB_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(2)));
const ALICE_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(1)));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await db.table("messages").clear();
	await db.table("chatSyncState").clear();
});

after(() => {
	db.close();
});

async function seedMessages(count) {
	const rows = [];
	for (let i = 1; i <= count; i++) {
		rows.push(
			toEncryptedRow(
				{
					ownerPubkey: ALICE_PUB,
					chatId: BOB_PUB,
					lamportTs: i,
					senderPubkey: i % 2 === 0 ? ALICE_PUB : BOB_PUB,
					id: `e${i}`,
					text: `сообщение ${i}`,
					status: "sent",
					msgId: `m${i}`,
				},
				MESSAGES_PLAINTEXT_FIELDS,
				DB_KEY,
			),
		);
	}
	await db.table("messages").bulkAdd(rows);
}

test("loadChatWindow: без курсора возвращает последние N сообщений (самые свежие)", async () => {
	await seedMessages(250);
	const { messages, hasMore } = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 });
	assert.equal(messages.length, 100);
	assert.equal(messages[0].lamportTs, 151);
	assert.equal(messages[99].lamportTs, 250);
	assert.equal(hasMore, true);
});

test("loadChatWindow: меньше сообщений, чем limit -> hasMore=false", async () => {
	await seedMessages(30);
	const { messages, hasMore } = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 });
	assert.equal(messages.length, 30);
	assert.equal(hasMore, false);
});

test("loadChatWindow: beforeSeq подгружает более старое окно (пагинация вверх)", async () => {
	await seedMessages(250);
	const first = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 });
	const oldestLoaded = first.messages[0]; // lamportTs=151
	const second = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100, beforeSeq: oldestLoaded.seq });
	assert.equal(second.messages.length, 100);
	assert.equal(second.messages[0].lamportTs, 51);
	assert.equal(second.messages[99].lamportTs, 150);
	assert.equal(second.hasMore, true);

	const third = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100, beforeSeq: second.messages[0].seq });
	assert.equal(third.messages.length, 50);
	assert.equal(third.hasMore, false);
});

test("loadChatWindow: устаревший/невалидный beforeSeq не бросает — просто отдаёт с начала", async () => {
	await seedMessages(30);
	const { messages, hasMore } = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100, beforeSeq: 999999 });
	assert.equal(messages.length, 30);
	assert.equal(hasMore, false);
});

test("loadChatWindow: не путает разные чаты", async () => {
	await seedMessages(5);
	const carolPub = "c".repeat(64);
	await db.table("messages").add(
		toEncryptedRow(
			{
				ownerPubkey: ALICE_PUB,
				chatId: carolPub,
				lamportTs: 1,
				senderPubkey: carolPub,
				id: "carol1",
				text: "для Кэрол",
				status: "sent",
				msgId: "cm1",
			},
			MESSAGES_PLAINTEXT_FIELDS,
			DB_KEY,
		),
	);
	const { messages } = await loadChatWindow(ALICE_PUB, carolPub, DB_KEY, { limit: 100 });
	assert.equal(messages.length, 1);
	assert.equal(messages[0].text, "для Кэрол");
});

test("loadChatWindow: не включает 'сиротские' строки delete/edit-маркеров в отдаваемую историю (этап 27-довесок-6)", async () => {
	await seedMessages(3);
	await db.table("messages").bulkAdd([
		toEncryptedRow(
			{
				ownerPubkey: ALICE_PUB,
				chatId: BOB_PUB,
				lamportTs: 4,
				senderPubkey: ALICE_PUB,
				id: "del-evt",
				text: buildDeletionText("m2"),
				status: "sent",
				msgId: "del-msgid",
			},
			MESSAGES_PLAINTEXT_FIELDS,
			DB_KEY,
		),
		toEncryptedRow(
			{
				ownerPubkey: ALICE_PUB,
				chatId: BOB_PUB,
				lamportTs: 5,
				senderPubkey: ALICE_PUB,
				id: "edit-evt",
				text: buildEditText("m1", "правка"),
				status: "sent",
				msgId: "edit-msgid",
			},
			MESSAGES_PLAINTEXT_FIELDS,
			DB_KEY,
		),
		toEncryptedRow(
			{
				ownerPubkey: ALICE_PUB,
				chatId: BOB_PUB,
				lamportTs: 6,
				senderPubkey: ALICE_PUB,
				id: "cur-evt",
				text: buildCursorText({ d: 3, r: 2 }),
				status: "sent",
				msgId: "cur-msgid",
			},
			MESSAGES_PLAINTEXT_FIELDS,
			DB_KEY,
		),
	]);
	const { messages } = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 });
	assert.equal(messages.length, 3, "маркерные строки не попадают в окно, только 3 исходных сообщения");
	assert.ok(messages.every((m) => m.msgId !== "del-msgid" && m.msgId !== "edit-msgid" && m.msgId !== "cur-msgid"));
});

test("loadChatWindow: нормализует старый формат вложения (attachment, единственное число) уже СОХРАНЁННОЙ строки в attachments-массив (этап B, MEDIA-SPEC.md §3.7)", async () => {
	const legacyAttachment = { type: "image", sha256: "c".repeat(64), blossomUrl: "http://127.0.0.1:8080", encryptionKey: "key==", mime: "image/png", size: 555, name: "legacy.png" };
	await db.table("messages").bulkAdd([
		toEncryptedRow(
			{ ownerPubkey: ALICE_PUB, chatId: BOB_PUB, lamportTs: 1, senderPubkey: ALICE_PUB, id: "e-legacy", text: "старое", status: "sent", msgId: "m-legacy", attachment: legacyAttachment },
			MESSAGES_PLAINTEXT_FIELDS,
			DB_KEY,
		),
	]);
	const { messages } = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 });
	assert.equal(messages.length, 1);
	assert.deepEqual(messages[0].attachments, [legacyAttachment], "строка, сохранённая ДО этапа B, всё равно рендерит своё вложение");
	assert.deepEqual(messages[0].attachment, legacyAttachment, "старое поле не удаляется — только дополняется новым");
});

test("markWindowLoaded: сохраняет курсор, не затирая другие поля chatSyncState", async () => {
	await db.table("chatSyncState").put(toEncryptedRow({ ownerPubkey: ALICE_PUB, chatId: BOB_PUB, lastReadLamportTs: 42 }, CHAT_SYNC_STATE_PLAINTEXT_FIELDS, DB_KEY));
	await markWindowLoaded(ALICE_PUB, DB_KEY, BOB_PUB, 12345);
	const row = fromEncryptedRow(await db.table("chatSyncState").get([ALICE_PUB, BOB_PUB]), DB_KEY);
	assert.equal(row.oldestLoadedSeq, 12345);
	assert.equal(row.lastReadLamportTs, 42, "не должен затирать другие поля той же строки");
});

// Живой баг 2026-10-20: открытый чат не обновлялся на новое сообщение. watchChatMessages —
// страховка через Dexie liveQuery, независимая от счётчика messagingActivity.
test("watchChatMessages: новая строка этой переписки -> onChange; чужая переписка — нет", async () => {
	const changes = [];
	const stop = watchChatMessages(ALICE_PUB, BOB_PUB, (n) => changes.push(n));
	await new Promise((r) => setTimeout(r, 50)); // первое значение — исходное, не изменение
	assert.deepEqual(changes, []);
	const row = (id, chatId) =>
		toEncryptedRow({ ownerPubkey: ALICE_PUB, chatId, lamportTs: 1, senderPubkey: BOB_PUB, id, text: "привет", status: "sent", msgId: id }, MESSAGES_PLAINTEXT_FIELDS, DB_KEY);
	await db.table("messages").add(row("live-1", BOB_PUB));
	for (let i = 0; i < 40 && changes.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
	assert.deepEqual(changes, [1]);
	await db.table("messages").add(row("other-1", "c".repeat(64)));
	await new Promise((r) => setTimeout(r, 150));
	assert.deepEqual(changes, [1], "строка другой переписки не будит этот чат");
	stop();
	await db.table("messages").add(row("live-2", BOB_PUB));
	await new Promise((r) => setTimeout(r, 150));
	assert.deepEqual(changes, [1], "после отписки — тишина");
});

function rowOf(fields) {
	return toEncryptedRow({ ownerPubkey: ALICE_PUB, chatId: BOB_PUB, senderPubkey: ALICE_PUB, status: "sent", text: "текст", ...fields }, MESSAGES_PLAINTEXT_FIELDS, DB_KEY);
}

test("loadChatWindow: страница служебных строк в голове индекса не съедает видимое окно", async () => {
	const rows = [];
	for (let i = 1; i <= 150; i++) rows.push(rowOf({ lamportTs: i, id: `e${i}`, msgId: `m${i}`, text: `сообщение ${i}` }));
	// Новее любых видимых: первая страница индекса (80) целиком служебная.
	for (let i = 0; i < 90; i++) rows.push(rowOf({ lamportTs: 10_000 + i, id: `ctl${i}`, msgId: `ctl${i}`, text: buildDeletionText(`m${i}`), ctl: true }));
	await db.table("messages").bulkAdd(rows);
	const { messages, hasMore } = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 });
	assert.equal(messages.length, 100);
	assert.equal(messages[0].lamportTs, 51);
	assert.equal(messages[99].lamportTs, 150);
	assert.equal(hasMore, true);
	assert.ok(messages.every((m) => !String(m.msgId).startsWith("ctl")));
});

test("loadChatWindow: запоздавший низкий Lamport не встаёт в конец последних", async () => {
	await seedMessages(50);
	await db.table("messages").add(rowOf({ lamportTs: 7, id: "late", msgId: "late", text: "опоздало" }));
	const { messages } = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 20 });
	assert.equal(messages[0].lamportTs, 31);
	assert.equal(messages[19].lamportTs, 50);
	assert.ok(!messages.some((m) => m.msgId === "late"));
	const around = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 });
	const idx = around.messages.findIndex((m) => m.msgId === "late");
	assert.ok(idx > 0 && idx < around.messages.length - 1);
	assert.equal(around.messages[idx].lamportTs, 7);
	assert.ok(around.messages[idx - 1].lamportTs <= 7);
	assert.ok(around.messages[idx + 1].lamportTs >= 7);
});

test("loadChatWindow: одинаковый Lamport сортируется отправителем и id", async () => {
	await db.table("messages").bulkAdd([
		rowOf({ lamportTs: 5, senderPubkey: "bbbb", id: "b", msgId: "b", text: "б" }),
		rowOf({ lamportTs: 5, senderPubkey: "aaaa", id: "a2", msgId: "a2", text: "а2" }),
		rowOf({ lamportTs: 5, senderPubkey: "aaaa", id: "a1", msgId: "a1", text: "а1" }),
	]);
	const { messages } = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 10 });
	assert.deepEqual(messages.map((m) => m.msgId), ["a1", "a2", "b"]);
});

test("loadChatWindow: служебный beforeSeq не курсор — отдаёт последние", async () => {
	await seedMessages(5);
	const ctl = await db.table("messages").add(rowOf({ lamportTs: 9, id: "ctl-anchor", msgId: "ctl-anchor", text: buildCursorText({ d: 1, r: 1 }), ctl: true }));
	const { messages } = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100, beforeSeq: ctl });
	assert.equal(messages.length, 5);
	assert.equal(messages[4].lamportTs, 5);
});

test("loadChatChangesAfterSeq: правка, удаление, реакция, курсор и чужая строка", async () => {
	const seq = await db.table("messages").add(rowOf({ lamportTs: 1, id: "e1", msgId: "m1", text: "старое" }));
	const stored = fromEncryptedRow(await db.table("messages").get(seq), DB_KEY);
	await db.table("messages").put(toEncryptedRow({ ...stored, text: "новое" }, MESSAGES_PLAINTEXT_FIELDS, DB_KEY));
	await db.table("messages").add(rowOf({ lamportTs: 2, id: "edit1", msgId: "edit1", text: buildEditText("m1", "новое"), ctl: true }));
	const edited = await loadChatChangesAfterSeq(ALICE_PUB, BOB_PUB, DB_KEY, seq);
	assert.deepEqual(edited.newcomers, []);
	assert.equal(edited.updates.length, 1);
	assert.equal(edited.updates[0].text, "новое");
	assert.ok(edited.maxSeq > seq);

	const tomb = fromEncryptedRow(await db.table("messages").get(seq), DB_KEY);
	await db.table("messages").put(toEncryptedRow({ ...tomb, deleted: true, text: "" }, MESSAGES_PLAINTEXT_FIELDS, DB_KEY));
	const delSeq = await db.table("messages").add(rowOf({ lamportTs: 3, id: "del1", msgId: "del1", text: buildDeletionText("m1"), ctl: true }));
	const tombstone = await loadChatChangesAfterSeq(ALICE_PUB, BOB_PUB, DB_KEY, edited.maxSeq);
	assert.equal(tombstone.updates.length, 1);
	assert.equal(tombstone.updates[0].deleted, true);
	assert.deepEqual(tombstone.deletedIds, []);

	await db.table("messages").delete(seq);
	const goneMarker = await db.table("messages").add(rowOf({ lamportTs: 4, id: "del2", msgId: "del2", text: buildDeletionText("m1"), ctl: true }));
	const gone = await loadChatChangesAfterSeq(ALICE_PUB, BOB_PUB, DB_KEY, delSeq);
	assert.deepEqual(gone.deletedIds, ["m1"]);
	assert.equal(gone.updates.length, 0);

	await db.table("messages").add(rowOf({ lamportTs: 5, id: "e2", msgId: "m2", text: "живое" }));
	const live = await db.table("messages").where("[ownerPubkey+chatId+msgId]").equals([ALICE_PUB, BOB_PUB, "m2"]).first();
	const livePlain = fromEncryptedRow(live, DB_KEY);
	await db.table("messages").put(toEncryptedRow({ ...livePlain, reactions: { [BOB_PUB]: { id: "heart", ts: 5 } } }, MESSAGES_PLAINTEXT_FIELDS, DB_KEY));
	await db.table("messages").add(rowOf({ lamportTs: 6, id: "react1", msgId: "react1", text: buildReactionText("m2", "heart", true), ctl: true }));
	const reacted = await loadChatChangesAfterSeq(ALICE_PUB, BOB_PUB, DB_KEY, goneMarker);
	assert.equal(reacted.updates.length, 1);
	assert.equal(reacted.updates[0].msgId, "m2");
	assert.equal(reacted.updates[0].reactions[BOB_PUB].id, "heart");

	const cursorSeq = await db.table("messages").add(rowOf({ lamportTs: 8, id: "cur1", msgId: "cur1", text: buildCursorText({ d: 1, r: 1 }), ctl: true }));
	const cursor = await loadChatChangesAfterSeq(ALICE_PUB, BOB_PUB, DB_KEY, reacted.maxSeq);
	assert.deepEqual(cursor.newcomers, []);
	assert.deepEqual(cursor.updates, []);
	assert.deepEqual(cursor.deletedIds, []);
	assert.equal(cursor.maxSeq, cursorSeq);

	const foreignSeq = await db.table("messages").add({
		ownerPubkey: ALICE_PUB,
		chatId: "d".repeat(64),
		lamportTs: 9,
		senderPubkey: ALICE_PUB,
		id: "foreign",
		msgId: "foreign",
		status: "sent",
		nonce: new Uint8Array(24),
		ciphertext: new Uint8Array(16),
	});
	const foreign = await loadChatChangesAfterSeq(ALICE_PUB, BOB_PUB, DB_KEY, cursorSeq);
	assert.equal(foreign.maxSeq, foreignSeq);
	assert.deepEqual(foreign.newcomers, []);
	assert.deepEqual(foreign.updates, []);
});
