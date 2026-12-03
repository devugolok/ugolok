import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { toEncryptedRow } from "../src/core/store/encrypted-table.js";
import { MESSAGES_PLAINTEXT_FIELDS, MLS_GROUPS_PLAINTEXT_FIELDS } from "../src/core/store/table-fields.js";
import { storeInboxRequest, listInboxRequests, suppressInboxForExistingChat, pruneInboxForExistingConversations } from "../src/domain/messaging/inbox-requests.js";
import { writeJournalEntry, listJournalEntries } from "../src/domain/notifications/journal.js";
import { deviceJoinPending } from "../src/ui/signals/chats.js";

const ALICE_PRIV = new Uint8Array(32).fill(4);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB = "d".repeat(64);
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});

after(() => {
	db.close();
});

beforeEach(async () => {
	await db.table("messages").clear();
	await db.table("mlsGroups").clear();
	await db.table("inboxRequests").clear();
	await db.table("journalEntries").clear();
	await db.table("journalReadCursor").clear();
	await db.table("outbox").clear();
});

async function messageFrom(contact) {
	await db.table("messages").add(toEncryptedRow({
		ownerPubkey: ALICE_PUB,
		chatId: contact,
		lamportTs: 1,
		senderPubkey: contact,
		id: `m-${contact.slice(0, 4)}`,
		text: "уже было",
		status: "sent",
		msgId: `msg-${contact.slice(0, 4)}`,
	}, MESSAGES_PLAINTEXT_FIELDS, DB_KEY));
}

test("welcome к уже существующей переписке не оставляет заявку и гасит запись журнала", async () => {
	await messageFrom(BOB);
	await storeInboxRequest(ALICE_PUB, DB_KEY, BOB, new Uint8Array([1, 2, 3]), 100, 0, { unreadable: true });
	await writeJournalEntry(ALICE_PUB, DB_KEY, {
		category: "inbox",
		title: "старый ключ",
		body: "",
		navTarget: { screen: "messages", contactPubkey: BOB },
		dedupKey: `inbox:${BOB}`,
	});
	const published = [];
	assert.equal(await suppressInboxForExistingChat(ALICE_PUB, DB_KEY, BOB, {
		privKey: ALICE_PRIV,
		publish: async (event) => {
			published.push(event);
			return { ok: true };
		},
	}), true);
	assert.equal((await listInboxRequests(ALICE_PUB, DB_KEY)).length, 0);
	assert.equal((await listJournalEntries(ALICE_PUB, DB_KEY))[0].read, true);
	assert.equal(published.length, 1);
	assert.equal(await suppressInboxForExistingChat(ALICE_PUB, DB_KEY, "e".repeat(64)), false);
});

test("заявка без сообщений и без группы остаётся", async () => {
	await storeInboxRequest(ALICE_PUB, DB_KEY, BOB, new Uint8Array([9]), 100);
	const kept = await pruneInboxForExistingConversations(ALICE_PUB, DB_KEY);
	assert.equal(kept.length, 1);
	assert.equal(kept[0].senderPubkey, BOB);
});

test("уже лежащая заявка снимается, когда сообщения появляются", async () => {
	await storeInboxRequest(ALICE_PUB, DB_KEY, BOB, new Uint8Array([9]), 100);
	await writeJournalEntry(ALICE_PUB, DB_KEY, {
		category: "inbox",
		title: "заявка",
		body: "",
		navTarget: { screen: "messages", contactPubkey: BOB },
		dedupKey: `inbox:${BOB}`,
	});
	await messageFrom(BOB);
	const kept = await pruneInboxForExistingConversations(ALICE_PUB, DB_KEY);
	assert.equal(kept.length, 0);
	assert.equal((await listJournalEntries(ALICE_PUB, DB_KEY))[0].read, true);
});

test("подключение устройства: пусто — нет, только история — да, группа есть — нет", async () => {
	assert.equal(await deviceJoinPending(ALICE_PUB, DB_KEY, []), false);
	await messageFrom(BOB);
	assert.equal(await deviceJoinPending(ALICE_PUB, DB_KEY, [BOB]), true);
	await db.table("mlsGroups").put(toEncryptedRow({
		ownerPubkey: ALICE_PUB,
		groupId: "g1",
		contactPubkey: BOB,
		generation: 0,
	}, MLS_GROUPS_PLAINTEXT_FIELDS, DB_KEY));
	assert.equal(await deviceJoinPending(ALICE_PUB, DB_KEY, [BOB]), false);
	// Телефон, у которого уже есть группа, не показывает плашку из-за другого чата без группы.
	await messageFrom("e".repeat(64));
	assert.equal(await deviceJoinPending(ALICE_PUB, DB_KEY, [BOB, "e".repeat(64)]), false);
});
