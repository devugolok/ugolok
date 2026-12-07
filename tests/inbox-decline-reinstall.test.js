import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { declineInboxInvite, listInboxRequests, storeInboxRequest } from "../src/domain/messaging/inbox-requests.js";
import { isBeforeChatDeletion, welcomeIsOldDeletedChat } from "../src/domain/messaging/chat-tombstone.js";
import { publishChatTombstones, syncChatTombstones } from "../src/domain/messaging/chat-tombstone-sync.js";
import { upsertMessage } from "../src/domain/messaging/chat.js";
import { rejectInboxRequestAction } from "../src/ui/signals/inbox.js";
import { GIFT_WRAP_ROUTES } from "../src/ui/signals/transport/routes/giftwrap.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const ALICE = bytesToHex(getPublicKey(ALICE_PRIV));
const STRANGER = bytesToHex(getPublicKey(new Uint8Array(32).fill(9)));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const WELCOME_AT = 100;

before(async () => {
	await db.open();
});

beforeEach(async () => {
	for (const name of ["inboxRequests", "chatTombstones", "chatGeneration", "messages", "mlsGroups", "chatActivity", "events", "outbox"]) {
		await db.table(name).clear();
	}
});

after(() => {
	db.close();
});

function welcomeRumor(createdAt, generation) {
	return {
		kind: 444,
		pubkey: STRANGER,
		content: "",
		created_at: createdAt,
		tags: [["gen", String(generation)]],
	};
}

async function deliverWelcome(rumor) {
	return GIFT_WRAP_ROUTES.get(444)({
		rumor,
		pubkeyHex: ALICE,
		privKey: ALICE_PRIV,
		dbKey: DB_KEY,
		publish: async () => ({ ok: true }),
		settings: {},
		deps: {},
	});
}

async function declineAndReinstall(generation = 0) {
	await storeInboxRequest(ALICE, DB_KEY, STRANGER, new Uint8Array([1, 2, 3]), WELCOME_AT, generation);
	const published = [];
	await declineInboxInvite(ALICE, DB_KEY, STRANGER, 500);
	const event = await publishChatTombstones(ALICE, ALICE_PRIV, DB_KEY, async (item) => {
		published.push(item);
		return { ok: true };
	});
	assert.equal(published.length, 1);
	assert.equal(published[0].kind, 30080);
	for (const name of ["inboxRequests", "chatTombstones", "chatGeneration", "messages", "mlsGroups", "outbox"]) {
		await db.table(name).clear();
	}
	await syncChatTombstones(ALICE, ALICE_PRIV, DB_KEY, async () => ({ ok: true }), [event]);
	return event;
}

test("отклонение публикует надгробие, после чистой базы старый Welcome не возвращает карточку", async () => {
	await declineAndReinstall(0);
	const outcome = await deliverWelcome(welcomeRumor(WELCOME_AT, 0));
	assert.equal(typeof outcome, "symbol");
	assert.equal(await db.table("inboxRequests").count(), 0);

	// Повтор с новым created_at, но тем же поколением — тот же мёртвый Welcome.
	const again = await deliverWelcome(welcomeRumor(900, 0));
	assert.equal(typeof again, "symbol");
	assert.equal(await db.table("inboxRequests").count(), 0);

	await storeInboxRequest(ALICE, DB_KEY, STRANGER, new Uint8Array([1]), WELCOME_AT, 0);
	assert.equal((await listInboxRequests(ALICE, DB_KEY)).length, 0);
	assert.equal(await db.table("inboxRequests").get([ALICE, STRANGER]), undefined);
});

test("более новое поколение после отклонения остаётся заявкой", async () => {
	await declineAndReinstall(0);
	const floor = (await db.table("chatGeneration").get([ALICE, STRANGER])).generation;
	const deletedAt = (await db.table("chatTombstones").get([ALICE, STRANGER])).deletedAt;
	assert.equal(await isBeforeChatDeletion(ALICE, STRANGER, deletedAt + 10), false);
	assert.equal(await welcomeIsOldDeletedChat(ALICE, STRANGER, floor + 1), false);
	await storeInboxRequest(ALICE, DB_KEY, STRANGER, new Uint8Array([9]), deletedAt + 10, floor + 1);
	const rows = await listInboxRequests(ALICE, DB_KEY);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].senderPubkey, STRANGER);
});

test("отклонение при живой переписке не ставит надгробие и не стирает сообщения", async () => {
	await upsertMessage(
		{ ownerPubkey: ALICE, chatId: STRANGER, lamportTs: 1, senderPubkey: STRANGER, id: "m1", text: "живое", status: "sent", msgId: "m1", sentAt: 40 },
		DB_KEY,
	);
	await storeInboxRequest(ALICE, DB_KEY, STRANGER, new Uint8Array([1]), WELCOME_AT, 0);
	const result = await declineInboxInvite(ALICE, DB_KEY, STRANGER, 500);
	assert.equal(result.tombstone, false);
	assert.equal(await db.table("chatTombstones").count(), 0);
	assert.equal(await db.table("chatGeneration").count(), 0);
	assert.equal(await db.table("messages").count(), 1);
	assert.equal(await db.table("inboxRequests").count(), 0);
});

test("кнопка отклонения публикует то же надгробие", async () => {
	await storeInboxRequest(ALICE, DB_KEY, STRANGER, new Uint8Array([1]), WELCOME_AT, 0);
	const published = [];
	await rejectInboxRequestAction(ALICE, STRANGER, {
		dbKey: DB_KEY,
		privKey: ALICE_PRIV,
		publish: async (event) => {
			published.push(event);
			return { ok: true };
		},
	});
	assert.equal(published.length, 1);
	assert.equal(published[0].kind, 30080);
	assert.equal(await db.table("inboxRequests").count(), 0);
	assert.ok(await db.table("chatTombstones").get([ALICE, STRANGER]));
});
