import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { listAvailableChannels, receiveChannelKeyGrant, receiveChannelMetadata } from "../src/domain/content/channel.js";
import {
	PROBLEMS_CHANNEL_NAME,
	collectProfilePubkeys,
	ensureProblemsChannel,
	islandAdminPubkey,
	problemsChannelId,
	problemsOpenDecision,
} from "../src/domain/content/problems-channel.js";
import { validateRuntimeConfig } from "../src/domain/settings/runtime-config.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const BOB_PRIV = new Uint8Array(32).fill(2);
const CAROL_PRIV = new Uint8Array(32).fill(3);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB_PUB = bytesToHex(getPublicKey(BOB_PRIV));
const CAROL_PUB = bytesToHex(getPublicKey(CAROL_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await db.table("channels").clear();
	await db.table("channelKeys").clear();
	await db.table("channelKeyMeta").clear();
	await db.table("channelReaders").clear();
	await db.table("channelVisibilityGroups").clear();
	await db.table("commentAllowlists").clear();
});

after(() => {
	db.close();
});

function capturingPublish(bucket) {
	return async (event) => {
		bucket.push(event);
		return { ok: true };
	};
}

test("id канала стабилен и не зависит от регистра pubkey", () => {
	const id = problemsChannelId(ALICE_PUB);
	assert.equal(problemsChannelId(ALICE_PUB.toUpperCase()), id);
	assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.throws(() => problemsChannelId("нет"), /pubkey/);
});

test("пункт меню открывает канал только когда строка уже есть локально", () => {
	assert.deepEqual(problemsOpenDecision("", true), { type: "stub" });
	assert.deepEqual(problemsOpenDecision(ALICE_PUB, false), { type: "stub" });
	assert.deepEqual(problemsOpenDecision(ALICE_PUB, true), { type: "channel", channelId: problemsChannelId(ALICE_PUB) });
});

test("adminPubkey в config.json — 64 hex, мусор отбрасывается; без ключа администратора нет", () => {
	assert.equal(validateRuntimeConfig({ adminPubkey: ALICE_PUB.toUpperCase() }).adminPubkey, ALICE_PUB);
	assert.equal("adminPubkey" in validateRuntimeConfig({ adminPubkey: "zz" }), false);
	assert.equal("adminPubkey" in validateRuntimeConfig({}), false);
	assert.equal(islandAdminPubkey(), "");
});

test("collectProfilePubkeys берёт pubkey профилей и не зацикливается на полной странице", async () => {
	const a = "a".repeat(64);
	const b = "b".repeat(64);
	const calls = [];
	const pubs = await collectProfilePubkeys(
		async (filters) => {
			calls.push(filters[0]);
			if (calls.length === 1) {
				return [
					{ pubkey: a, created_at: 30 },
					{ pubkey: b, created_at: 20 },
					{ pubkey: "не ключ", created_at: 10 },
				];
			}
			return [{ pubkey: a, created_at: 5 }];
		},
		{ pageSize: 3, maxPages: 4 },
	);
	assert.deepEqual(pubs.sort(), [a, b].sort());
	assert.equal(calls.length, 2);
	assert.equal(calls[1].until, 9);
});

test("администратор создаёт обычный канал один раз и Боб видит его в «Доступные»", async () => {
	const published = [];
	const first = await ensureProblemsChannel({
		ownerPubkey: ALICE_PUB,
		ownerPrivKey: ALICE_PRIV,
		dbKey: DB_KEY,
		adminPubkey: ALICE_PUB,
		publish: capturingPublish(published),
		relayState: async () => "absent",
		listReaderPubkeys: async () => [BOB_PUB, ALICE_PUB, "мусор"],
	});
	const channelId = problemsChannelId(ALICE_PUB);
	assert.equal(first.reason, "ok");
	assert.equal(first.created, true);
	assert.equal(first.channelId, channelId);
	assert.equal(first.granted, 1);

	const meta = published.filter((event) => event.kind === 30060);
	assert.equal(meta.length, 1);
	assert.equal(meta[0].tags.find((tag) => tag[0] === "d")[1], channelId);
	const toBob = published.filter((event) => event.kind === 30053 && event.tags.find((tag) => tag[0] === "p")?.[1] === BOB_PUB);
	assert.equal(toBob.length, 1);

	await receiveChannelKeyGrant(BOB_PUB, BOB_PRIV, DB_KEY, ALICE_PUB, toBob[0]);
	await receiveChannelMetadata(BOB_PUB, DB_KEY, meta[0]);
	const available = await listAvailableChannels(BOB_PUB, DB_KEY);
	assert.equal(available.length, 1);
	assert.equal(available[0].id, channelId);
	assert.equal(available[0].name, PROBLEMS_CHANNEL_NAME);
	assert.equal(available[0].role, "available");

	const again = await ensureProblemsChannel({
		ownerPubkey: ALICE_PUB,
		ownerPrivKey: ALICE_PRIV,
		dbKey: DB_KEY,
		adminPubkey: ALICE_PUB,
		publish: capturingPublish(published),
		relayState: async () => "absent",
		listReaderPubkeys: async () => [BOB_PUB],
	});
	assert.equal(again.created, false);
	assert.equal(again.granted, 0);
	assert.equal(published.filter((event) => event.kind === 30060).length, 1);
	assert.equal(published.filter((event) => event.kind === 30053 && event.tags.find((tag) => tag[0] === "p")?.[1] === BOB_PUB).length, 1);
});

test("повторный вход догоняет того, кто появился, пока администратора не было", async () => {
	const published = [];
	const first = await ensureProblemsChannel({
		ownerPubkey: ALICE_PUB,
		ownerPrivKey: ALICE_PRIV,
		dbKey: DB_KEY,
		adminPubkey: ALICE_PUB,
		publish: capturingPublish(published),
		relayState: async () => "absent",
		listReaderPubkeys: async () => [BOB_PUB],
	});
	assert.equal(first.reason, "ok");
	assert.equal(first.granted, 1);

	const again = await ensureProblemsChannel({
		ownerPubkey: ALICE_PUB,
		ownerPrivKey: ALICE_PRIV,
		dbKey: DB_KEY,
		adminPubkey: ALICE_PUB,
		publish: capturingPublish(published),
		relayState: async () => "present",
		listReaderPubkeys: async () => [BOB_PUB, CAROL_PUB],
	});
	assert.equal(again.created, false);
	assert.equal(again.reason, "ok");
	assert.equal(again.granted, 1);
	const toBob = published.filter((event) => event.kind === 30053 && event.tags.find((tag) => tag[0] === "p")?.[1] === BOB_PUB);
	const toCarol = published.filter((event) => event.kind === 30053 && event.tags.find((tag) => tag[0] === "p")?.[1] === CAROL_PUB);
	assert.equal(toBob.length, 1);
	assert.equal(toCarol.length, 1);
	assert.equal(published.filter((event) => event.kind === 30060).length, 1);

	await receiveChannelKeyGrant(CAROL_PUB, CAROL_PRIV, DB_KEY, ALICE_PUB, toCarol[0]);
	await receiveChannelMetadata(CAROL_PUB, DB_KEY, published.find((event) => event.kind === 30060));
	const available = await listAvailableChannels(CAROL_PUB, DB_KEY);
	assert.equal(available.length, 1);
	assert.equal(available[0].name, PROBLEMS_CHANNEL_NAME);
});

test("не администратор канал не создаёт", async () => {
	const published = [];
	const result = await ensureProblemsChannel({
		ownerPubkey: BOB_PUB,
		ownerPrivKey: BOB_PRIV,
		dbKey: DB_KEY,
		adminPubkey: ALICE_PUB,
		publish: capturingPublish(published),
		relayState: async () => "absent",
		listReaderPubkeys: async () => [ALICE_PUB],
	});
	assert.equal(result.reason, "not-admin");
	assert.equal(published.length, 0);
	assert.equal(await db.table("channels").count(), 0);
});

test("канал уже на реле или удалён — второй раз не создаём", async () => {
	const present = [];
	const waiting = await ensureProblemsChannel({
		ownerPubkey: ALICE_PUB,
		ownerPrivKey: ALICE_PRIV,
		dbKey: DB_KEY,
		adminPubkey: ALICE_PUB,
		publish: capturingPublish(present),
		relayState: async () => "present",
		listReaderPubkeys: async () => [BOB_PUB],
	});
	assert.equal(waiting.reason, "await-key");
	assert.equal(present.length, 0);

	const removed = [];
	const deleted = await ensureProblemsChannel({
		ownerPubkey: ALICE_PUB,
		ownerPrivKey: ALICE_PRIV,
		dbKey: DB_KEY,
		adminPubkey: ALICE_PUB,
		publish: capturingPublish(removed),
		relayState: async () => "deleted",
		listReaderPubkeys: async () => [BOB_PUB],
	});
	assert.equal(deleted.reason, "deleted");
	assert.equal(removed.length, 0);
	assert.equal(await db.table("channels").count(), 0);
});
