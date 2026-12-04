// Живой тест 2026-10-21 — число подписчиков канала (только владельцу).
import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createChannel, countChannelSubscribers, countSubscribersForChannels, subscriberCountFrom, receiveChannelKeyGrant, receiveAllowlistUpdate } from "../src/domain/content/channel.js";
import { handleIncomingSubscribeRequest, handleIncomingUnsubscribeRequest } from "../src/domain/content/channel-access.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const BOB_PRIV = new Uint8Array(32).fill(2);
const CAROL_PRIV = new Uint8Array(32).fill(4);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB_PUB = bytesToHex(getPublicKey(BOB_PRIV));
const CAROL_PUB = bytesToHex(getPublicKey(CAROL_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const ok = async () => ({ ok: true });

before(async () => db.open());
beforeEach(async () => {
	for (const t of ["channels", "channelKeys", "channelKeyMeta", "channelReaders", "commentAllowlists", "channelVisibilityGroups", "groups", "groupMembers"]) await db.table(t).clear();
});
after(() => db.close());

test("subscriberCountFrom: без владельца, без дублей и мусора", () => {
	assert.equal(subscriberCountFrom(undefined, "a"), 0);
	assert.equal(subscriberCountFrom(["a", "b", "b", "", null, "c"], "a"), 2);
});

test("countChannelSubscribers следует за подпиской/отпиской", async () => {
	await db.table("groups").add({ owner: ALICE_PUB, id: "friends", name: "Друзья" });
	await db.table("groupMembers").add({ groupId: "friends", pubkey: BOB_PUB });
	await db.table("groupMembers").add({ groupId: "friends", pubkey: CAROL_PUB });
	const { channelId } = await createChannel(ALICE_PUB, ALICE_PRIV, DB_KEY, { name: "К", description: "", rules: "" }, ["friends"], ok);
	assert.equal(await countChannelSubscribers(ALICE_PUB, DB_KEY, channelId), 0);
	await handleIncomingSubscribeRequest(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, BOB_PUB, ok);
	await handleIncomingSubscribeRequest(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, CAROL_PUB, ok);
	assert.equal(await countChannelSubscribers(ALICE_PUB, DB_KEY, channelId), 2);
	await handleIncomingUnsubscribeRequest(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, BOB_PUB, ok);
	assert.equal(await countChannelSubscribers(ALICE_PUB, DB_KEY, channelId), 1);
	assert.equal(await countChannelSubscribers(ALICE_PUB, DB_KEY, "нет-такого"), null);
});

test("подписчик видит то же число, что владелец; пока allowlist не дошёл — null, не 0", async () => {
	await db.table("groups").add({ owner: ALICE_PUB, id: "friends", name: "Друзья" });
	await db.table("groupMembers").add({ groupId: "friends", pubkey: BOB_PUB });
	await db.table("groupMembers").add({ groupId: "friends", pubkey: CAROL_PUB });
	const created = [];
	const { channelId } = await createChannel(ALICE_PUB, ALICE_PRIV, DB_KEY, { name: "К", description: "", rules: "" }, ["friends"], async (e) => (created.push(e), { ok: true }));
	const grantBob = created.filter((e) => e.kind === 30053).find((e) => e.tags.find((t) => t[0] === "p")[1] === BOB_PUB);
	await receiveChannelKeyGrant(BOB_PUB, BOB_PRIV, DB_KEY, ALICE_PUB, grantBob);
	assert.equal(await countChannelSubscribers(BOB_PUB, DB_KEY, channelId), null, "до allowlist — неизвестно");
	const out = [];
	const cap = async (e) => (out.push(e), { ok: true });
	await handleIncomingSubscribeRequest(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, CAROL_PUB, cap);
	await handleIncomingSubscribeRequest(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, BOB_PUB, cap);
	const latest = out.filter((e) => e.kind === 30054).at(-1);
	await receiveAllowlistUpdate(BOB_PUB, DB_KEY, BOB_PUB, latest);
	assert.equal(await countChannelSubscribers(BOB_PUB, DB_KEY, channelId), 2, "Боб считает себя и Кэрол, не создателя");
	assert.equal(await countChannelSubscribers(ALICE_PUB, DB_KEY, channelId), 2);
	assert.deepEqual(await countSubscribersForChannels(BOB_PUB, DB_KEY, [channelId, "нет"]), { [channelId]: 2, нет: null });
});

test("UI: шапка канала и списки «Мои», «Подписки» и «Доступные» показывают счётчик", () => {
	const screen = readFileSync(new URL("../src/ui/screens/channel.jsx", import.meta.url), "utf8");
	assert.match(screen, /const channelRole = channelRow\?\.role \?\? null;/);
	assert.doesNotMatch(screen, /ownerView/);
	const list = readFileSync(new URL("../src/ui/screens/channels.jsx", import.meta.url), "utf8");
	// NAY-137 вернул блок «Подписки» на этот экран. Счётчик у «Мои», «Подписки» и «Доступные».
	assert.equal(list.match(/subscriberCounts=\{subscriberCounts\}/g)?.length, 3);
	const feed = readFileSync(new URL("../src/ui/components/channel-feed.jsx", import.meta.url), "utf8");
	assert.match(feed, /typeof subscriberCount === "number" \? ` · \$\{tPlural\("channel\.subscribersCount", subscriberCount\)\}`/);
	for (const loc of ["de", "en", "es", "fr", "it", "ja", "nl", "pl", "pt", "ru", "tr", "zh"]) {
		const d = JSON.parse(readFileSync(new URL(`../src/ui/i18n/locales/${loc}.json`, import.meta.url), "utf8"));
		assert.ok(d.channel.subscribersCount?.other?.includes("{{count}}"), loc);
	}
});
