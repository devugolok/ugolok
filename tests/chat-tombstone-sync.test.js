import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { computeGroupId, upsertMessage } from "../src/domain/messaging/chat.js";
import { putChatTombstone } from "../src/domain/messaging/chat-tombstone.js";
import { toEncryptedRow } from "../src/core/store/encrypted-table.js";
import { MLS_GROUPS_PLAINTEXT_FIELDS } from "../src/core/store/table-fields.js";
import { storeInboxRequest } from "../src/domain/messaging/inbox-requests.js";
import { touchChatActivity } from "../src/domain/messaging/chat-activity.js";
import {
	buildChatTombstoneEvent,
	parseChatTombstoneEvent,
	mergeTombstoneItems,
	syncChatTombstones,
	publishChatTombstones,
} from "../src/domain/messaging/chat-tombstone-sync.js";

const ALICE_PRIV = new Uint8Array(32).fill(4);
const ALICE = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB = bytesToHex(getPublicKey(new Uint8Array(32).fill(5)));
const CAROL = bytesToHex(getPublicKey(new Uint8Array(32).fill(6)));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});
beforeEach(async () => {
	for (const name of ["chatTombstones", "messages", "chatActivity", "inboxRequests", "events", "outbox", "mlsGroups", "chatGeneration"]) {
		await db.table(name).clear();
	}
});
after(() => db.close());

function groupOf(peer) {
	return bytesToHex(computeGroupId(ALICE, peer));
}

test("событие 30080 зашифровано себе: ключа собеседника нет ни в тегах, ни в открытом виде", () => {
	const event = buildChatTombstoneEvent(ALICE_PRIV, [{ c: BOB, g: groupOf(BOB), t: 100 }], 1_700_000_000);
	assert.equal(event.kind, 30080);
	assert.equal(event.tags.length, 1);
	assert.equal(event.tags[0][0], "d");
	assert.match(event.tags[0][1], /^[0-9a-f]{64}$/);
	assert.equal(JSON.stringify(event.tags).includes(BOB), false);
	assert.equal(event.content.includes(BOB), false);
	assert.deepEqual(parseChatTombstoneEvent(event, ALICE_PRIV), [{ c: BOB, g: groupOf(BOB), t: 100 }]);
});

test("слияние: два устройства удалили разных людей, оба надгробия остаются", () => {
	const merged = mergeTombstoneItems(
		[{ c: BOB, g: groupOf(BOB), t: 10 }],
		[{ c: CAROL, g: groupOf(CAROL), t: 20 }, { c: BOB, g: groupOf(BOB), t: 5 }],
	);
	assert.deepEqual(merged, [
		{ c: BOB, g: groupOf(BOB), t: 10 },
		{ c: CAROL, g: groupOf(CAROL), t: 20 },
	]);
});

test("пустой ответ реле: локальные надгробия уходят на реле, повторно — нет", async () => {
	await putChatTombstone({ ownerPubkey: ALICE, contactPubkey: BOB, groupId: groupOf(BOB), deletedAt: 50 });
	const published = [];
	const first = await syncChatTombstones(ALICE, ALICE_PRIV, DB_KEY, async (event) => {
		published.push(event);
		return { ok: true };
	}, []);
	assert.equal(first.published, true);
	assert.equal(published.length, 1);
	assert.equal(published[0].kind, 30080);
	const again = [];
	const second = await syncChatTombstones(ALICE, ALICE_PRIV, DB_KEY, async (event) => {
		again.push(event);
		return { ok: true };
	}, published);
	assert.equal(second.published, false);
	assert.equal(again.length, 0);
});

test("запрос к реле не удался — локальное не публикуем поверх неизвестного", async () => {
	await putChatTombstone({ ownerPubkey: ALICE, contactPubkey: BOB, groupId: groupOf(BOB), deletedAt: 50 });
	const published = [];
	const result = await syncChatTombstones(ALICE, ALICE_PRIV, DB_KEY, async (event) => {
		published.push(event);
		return { ok: true };
	}, undefined);
	assert.equal(result.published, false);
	assert.equal(published.length, 0);
});

test("чужое надгробие поднимается до истории и стирает уже накатанное старое", async () => {
	await upsertMessage(
		{ ownerPubkey: ALICE, chatId: BOB, lamportTs: 1, senderPubkey: BOB, id: "old", text: "старое", status: "sent", msgId: "old", sentAt: 40 },
		DB_KEY,
	);
	await upsertMessage(
		{ ownerPubkey: ALICE, chatId: BOB, lamportTs: 2, senderPubkey: BOB, id: "new", text: "новое", status: "sent", msgId: "new", sentAt: 80 },
		DB_KEY,
	);
	await touchChatActivity(ALICE, DB_KEY, BOB, BOB, 40);
	await storeInboxRequest(ALICE, DB_KEY, BOB, new Uint8Array([1]), 30);
	const remote = buildChatTombstoneEvent(ALICE_PRIV, [{ c: BOB, g: groupOf(BOB), t: 50 }], 60);
	const result = await syncChatTombstones(ALICE, ALICE_PRIV, DB_KEY, null, [remote]);
	assert.ok(result.purged >= 2);
	const left = await db.table("messages").where("[ownerPubkey+chatId]").equals([ALICE, BOB]).toArray();
	assert.equal(left.length, 1);
	assert.equal(left[0].id, "new");
	assert.equal(await db.table("chatActivity").get([ALICE, BOB]), undefined);
	assert.equal(await db.table("inboxRequests").get([ALICE, BOB]), undefined);
	await upsertMessage(
		{ ownerPubkey: ALICE, chatId: BOB, lamportTs: 3, senderPubkey: BOB, id: "replay", text: "снова", status: "sent", msgId: "replay", sentAt: 45 },
		DB_KEY,
		"mirror",
	);
	assert.equal(await db.table("messages").where("[ownerPubkey+chatId]").equals([ALICE, BOB]).count(), 1);
});

test("нечитаемое событие с реле не затираем своей публикацией", async () => {
	await putChatTombstone({ ownerPubkey: ALICE, contactPubkey: BOB, groupId: groupOf(BOB), deletedAt: 50 });
	const published = [];
	const result = await syncChatTombstones(
		ALICE,
		ALICE_PRIV,
		DB_KEY,
		async (event) => {
			published.push(event);
			return { ok: true };
		},
		[{ kind: 30080, content: "не шифр", pubkey: ALICE, tags: [["d", "ab"]], created_at: 1, id: "z" }],
	);
	assert.equal(result.published, false);
	assert.equal(published.length, 0);
	assert.equal((await db.table("chatTombstones").get([ALICE, BOB])).deletedAt, 50);
});

test("синхронизация стирает группу старого поколения, даже если её поставили после удаления", async () => {
	const remote = buildChatTombstoneEvent(ALICE_PRIV, [{ c: BOB, g: groupOf(BOB), t: 50, n: 5000 }], 60);
	await db.table("mlsGroups").put(toEncryptedRow({
		ownerPubkey: ALICE, groupId: groupOf(BOB), contactPubkey: BOB, state: "x", generation: 0, installedAt: 80,
	}, MLS_GROUPS_PLAINTEXT_FIELDS, DB_KEY));
	await syncChatTombstones(ALICE, ALICE_PRIV, DB_KEY, null, [remote]);
	assert.equal(await db.table("mlsGroups").get([ALICE, groupOf(BOB)]), undefined);
	await db.table("mlsGroups").put(toEncryptedRow({
		ownerPubkey: ALICE, groupId: groupOf(BOB), contactPubkey: BOB, state: "x", generation: 5000, installedAt: 80,
	}, MLS_GROUPS_PLAINTEXT_FIELDS, DB_KEY));
	await syncChatTombstones(ALICE, ALICE_PRIV, DB_KEY, null, [remote]);
	assert.ok(await db.table("mlsGroups").get([ALICE, groupOf(BOB)]));
});

test("publishChatTombstones без локальных удалений ничего не шлёт", async () => {
	const published = [];
	const event = await publishChatTombstones(ALICE, ALICE_PRIV, DB_KEY, async (item) => {
		published.push(item);
		return { ok: true };
	});
	assert.equal(event, null);
	assert.equal(published.length, 0);
});
