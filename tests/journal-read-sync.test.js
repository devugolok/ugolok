import "fake-indexeddb/auto";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { db } from "../src/core/store/database.js";
import { writeJournalEntry, listJournalEntries, markChatJournalRead, markChannelJournalRead } from "../src/domain/notifications/journal.js";

const OWNER = "owner-pk";
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

beforeEach(async () => {
	await db.table("journalEntries").clear();
});

async function add(category, navTarget, occurredAt) {
	return writeJournalEntry(OWNER, DB_KEY, { category, title: "t", body: "b", navTarget, occurredAt });
}

test("прочтение чата гасит записи о его сообщениях, но не звонки и не другие чаты", async () => {
	const a = await add("messages", { screen: "messages", contactPubkey: "alice" }, 1000);
	const b = await add("messages", { screen: "messages", contactPubkey: "bob" }, 1000);
	const call = await add("calls", { screen: "messages", contactPubkey: "alice" }, 1000);
	const later = await add("messages", { screen: "messages", contactPubkey: "alice" }, 9000);
	assert.equal(await markChatJournalRead(OWNER, DB_KEY, "alice", 5000), 1);
	const byId = Object.fromEntries((await listJournalEntries(OWNER, DB_KEY)).map((e) => [e.id, e.read]));
	assert.equal(byId[a.id], true);
	assert.equal(byId[b.id], false);
	assert.equal(byId[call.id], false);
	assert.equal(byId[later.id], false, "пришло после прочтения — остаётся новым");
});

test("прочтение канала до курсора гасит посты/комментарии/чат канала, не модерацию", async () => {
	const post = await add("channels", { screen: "channels", channelId: "c1", postId: "p", subTab: "posts" }, 100_000);
	const chat = await add("channels", { screen: "channels", channelId: "c1", subTab: "chat" }, 150_000);
	const mod = await add("channels", { screen: "channels", channelId: "c1", subTab: "moderation" }, 100_000);
	const other = await add("channels", { screen: "channels", channelId: "c2", subTab: "posts" }, 100_000);
	const newer = await add("channels", { screen: "channels", channelId: "c1", subTab: "posts" }, 300_000);
	assert.equal(await markChannelJournalRead(OWNER, DB_KEY, "c1", 200), 2);
	const byId = Object.fromEntries((await listJournalEntries(OWNER, DB_KEY)).map((e) => [e.id, e.read]));
	assert.deepEqual([byId[post.id], byId[chat.id], byId[mod.id], byId[other.id], byId[newer.id]], [true, true, false, false, false]);
});

test("UI: чтение чата и каналов вызывает синхронизацию Журнала", () => {
	const chats = readFileSync(new URL("../src/ui/signals/chats.js", import.meta.url), "utf8");
	assert.match(chats, /finally \{\s*await syncChatJournalRead\(ownerPubkey, dbKey, contactPubkey\);/);
	for (const f of ["../src/ui/screens/channel.jsx", "../src/ui/components/channel-post-page.jsx", "../src/ui/components/channel-chat.jsx"]) {
		assert.match(readFileSync(new URL(f, import.meta.url), "utf8"), /syncChannelJournalRead\(ownerPubkey, dbKey, channelId, /, f);
	}
});
