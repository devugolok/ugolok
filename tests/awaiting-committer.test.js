import "fake-indexeddb/auto";
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { selectAwaitingCommitter } from "../src/domain/messaging/awaiting-committer.js";
import { loadPendingOutgoingMsgIds } from "../src/core/sync/lazy-chat.js";
import { enqueuePendingOutgoingMessage } from "../src/domain/messaging/chat.js";

const ME = "aa".repeat(32);
const BOB = "bb".repeat(32);
const CAROL = "cc".repeat(32);
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});
beforeEach(async () => {
	await db.table("pendingOutgoingMessages").clear();
});

// Живой прогон 0.0.27 (прод): после отправки голосового в существующую переписку на ~1 с мигала
// «The conversation isn't created yet…» — строка "queued" пишется до сети, и окно перечитывалось,
// пока отправка шла.
test("selectAwaitingCommitter: своё queued-сообщение, которое просто отправляется (нет в очереди), — не «ждём коммиттера»", () => {
	const messages = [
		{ msgId: "m1", senderPubkey: ME, status: "queued" },
		{ msgId: "m0", senderPubkey: ME, status: "sent" },
	];
	assert.deepEqual(selectAwaitingCommitter(messages, ME, new Set()), []);
	assert.deepEqual(selectAwaitingCommitter(messages, ME, undefined), []);
});

test("selectAwaitingCommitter: только свои queued из очереди pendingOutgoingMessages", () => {
	const messages = [
		{ msgId: "m1", senderPubkey: ME, status: "queued" },
		{ msgId: "m2", senderPubkey: ME, status: "queued" },
		{ msgId: "m3", senderPubkey: BOB, status: "queued" },
		{ msgId: "m4", senderPubkey: ME, status: "sent" },
	];
	const picked = selectAwaitingCommitter(messages, ME, new Set(["m2", "m3", "m4"]));
	assert.deepEqual(picked.map((m) => m.msgId), ["m2"]);
});

test("loadPendingOutgoingMsgIds: msgId очереди этой переписки, без чужих и без старых записей без msgId", async () => {
	await enqueuePendingOutgoingMessage(ME, DB_KEY, { contactPubkey: BOB, lamportTs: 5, msgId: "m-bob" });
	await enqueuePendingOutgoingMessage(ME, DB_KEY, { contactPubkey: CAROL, lamportTs: 6, msgId: "m-carol" });
	await db.table("pendingOutgoingMessages").put({ ownerPubkey: ME, contactPubkey: BOB, lamportTs: 1, nonce: new Uint8Array(1), ciphertext: new Uint8Array(1) });
	const ids = await loadPendingOutgoingMsgIds(ME, BOB);
	assert.deepEqual([...ids], ["m-bob"]);
	assert.equal((await loadPendingOutgoingMsgIds(BOB, ME)).size, 0);
});
