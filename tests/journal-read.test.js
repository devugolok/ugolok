import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { writeJournalEntry, listJournalEntries, markJournalEntryRead, notifyAndLog } from "../src/domain/notifications/journal.js";
import { DEFAULT_SETTINGS } from "../src/domain/settings/ui-settings.js";
import {
	compactJournalCursor,
	entryCoveredByCursor,
	markJournalReadAll,
	markJournalReadChat,
	rebuildJournalRead,
	backfillJournalReadCursor,
	shouldBackfillJournalCursor,
	buildJournalReadEvent,
} from "../src/domain/notifications/journal-read.js";

const ALICE_PRIV = new Uint8Array(32).fill(7);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const BOB = "b".repeat(64);
const CAROL = "c".repeat(64);

before(async () => {
	await db.open();
});

after(() => {
	db.close();
});

beforeEach(async () => {
	await db.table("journalEntries").clear();
	await db.table("journalReadCursor").clear();
	await db.table("events").clear();
	await db.table("outbox").clear();
});

test("отметить всё — одно число, ключей нет, миллион событий закрыт этой меткой", async () => {
	await writeJournalEntry(ALICE_PUB, DB_KEY, { category: "messages", title: "a", body: "", navTarget: {}, occurredAt: 1_000 });
	await writeJournalEntry(ALICE_PUB, DB_KEY, { category: "messages", title: "b", body: "", navTarget: {}, occurredAt: 5_000_000 });
	const published = [];
	const cursor = await markJournalReadAll(ALICE_PUB, ALICE_PRIV, DB_KEY, async (event) => {
		published.push(event);
		return { ok: true };
	});
	assert.equal(cursor.keys.length, 0);
	assert.ok(cursor.readUntil >= 5_000_000);
	assert.equal(published.length, 1);
	assert.equal(published[0].kind, 30079);
	const million = { category: "messages", occurredAt: 1_000_000, titleKey: "t", navTarget: { n: 1 } };
	assert.equal(entryCoveredByCursor(cursor, million), true);
	assert.ok((await listJournalEntries(ALICE_PUB, DB_KEY)).every((e) => e.read));
});

test("точечные прочтения держатся маленьким набором и сжимаются на 128", () => {
	const keys = [];
	for (let i = 1; i <= 200; i++) keys.push(`e:messages:${i}:title:""`);
	const cursor = compactJournalCursor({ readUntil: 0, chats: {}, channels: {}, keys, updatedAt: 1 });
	assert.ok(cursor.keys.length <= 128);
	assert.ok(cursor.readUntil >= 72);
	assert.equal(entryCoveredByCursor(cursor, { category: "messages", occurredAt: cursor.readUntil, titleKey: "title", navTarget: null }), true);
	assert.equal(entryCoveredByCursor(cursor, { category: "messages", occurredAt: cursor.readUntil + 1, titleKey: "title", navTarget: null }), false);
});

test("курсор чата закрывает только этот чат, не звонок и не другого человека", async () => {
	const published = [];
	const cursor = await markJournalReadChat(ALICE_PUB, ALICE_PRIV, DB_KEY, BOB, 5_000, async (event) => {
		published.push(event);
		return { ok: true };
	});
	assert.equal(entryCoveredByCursor(cursor, { category: "messages", occurredAt: 4_000, navTarget: { screen: "messages", contactPubkey: BOB } }), true);
	assert.equal(entryCoveredByCursor(cursor, { category: "messages", occurredAt: 4_000, navTarget: { screen: "messages", contactPubkey: CAROL } }), false);
	assert.equal(entryCoveredByCursor(cursor, { category: "calls", occurredAt: 4_000, navTarget: { screen: "messages", contactPubkey: BOB } }), false);
	assert.equal(published.length, 1);
});

test("прочитанное курсором не всплывает снова и не заводит новую запись", async () => {
	await writeJournalEntry(ALICE_PUB, DB_KEY, { category: "messages", title: "старое", body: "", navTarget: {}, occurredAt: 1_000 });
	await markJournalReadAll(ALICE_PUB, ALICE_PRIV, DB_KEY, async () => ({ ok: true }));
	await db.table("journalEntries").clear();
	const popups = [];
	const backend = {
		showPopup: (title, body) => popups.push({ title, body }),
		playSound() {},
		setBadgeCount() {},
	};
	const covered = await notifyAndLog(
		ALICE_PUB,
		DB_KEY,
		DEFAULT_SETTINGS,
		"messages",
		null,
		{ title: "старое", body: "", navTarget: {}, occurredAt: 1_000 },
		null,
		backend,
	);
	assert.equal(covered, "covered");
	assert.equal(popups.length, 0);
	assert.equal((await listJournalEntries(ALICE_PUB, DB_KEY)).length, 0);
	const level = await notifyAndLog(
		ALICE_PUB,
		DB_KEY,
		DEFAULT_SETTINGS,
		"messages",
		null,
		{ title: "новое", body: "", navTarget: {}, occurredAt: Date.now() + 60_000 },
		null,
		backend,
	);
	assert.notEqual(level, "covered");
	assert.equal(popups.length, 1);
	assert.equal((await listJournalEntries(ALICE_PUB, DB_KEY)).length, 1);
});

test("новое устройство пишет старое событие уже прочитанным, если оно не новее метки", async () => {
	await markJournalReadAll(ALICE_PUB, ALICE_PRIV, DB_KEY, async () => ({ ok: true }));
	await db.table("journalEntries").clear();
	const entry = await writeJournalEntry(ALICE_PUB, DB_KEY, { category: "messages", title: "старое", body: "", navTarget: {}, occurredAt: 1_000 });
	assert.equal(entry.read, true);
	const fresh = await writeJournalEntry(ALICE_PUB, DB_KEY, { category: "messages", title: "новое", body: "", navTarget: {}, occurredAt: Date.now() + 60_000 });
	assert.equal(fresh.read, false);
});

test("более свежий курсор с реле помечает локальные записи прочитанными", async () => {
	const unread = await writeJournalEntry(ALICE_PUB, DB_KEY, { category: "messages", title: "x", body: "", navTarget: {}, occurredAt: 2_000 });
	assert.equal(unread.read, false);
	const event = buildJournalReadEvent(ALICE_PRIV, { readUntil: 3_000, chats: {}, channels: {}, keys: [], updatedAt: Date.now() }, 50);
	await rebuildJournalRead(ALICE_PUB, ALICE_PRIV, DB_KEY, [event]);
	const list = await listJournalEntries(ALICE_PUB, DB_KEY);
	assert.equal(list.find((e) => e.id === unread.id).read, true);
});

test("пустой журнал не публикует курсор, а сбой запроса к реле не запускает заливку", async () => {
	const published = [];
	const publish = async (event) => {
		published.push(event);
		return { ok: true };
	};
	await backfillJournalReadCursor(ALICE_PUB, ALICE_PRIV, DB_KEY, publish);
	assert.equal(published.length, 0);
	await writeJournalEntry(ALICE_PUB, DB_KEY, { category: "messages", title: "не прочитано", body: "", navTarget: {} });
	await backfillJournalReadCursor(ALICE_PUB, ALICE_PRIV, DB_KEY, publish);
	assert.equal(published.length, 0);
	await markJournalEntryRead((await listJournalEntries(ALICE_PUB, DB_KEY))[0].id);
	assert.equal(shouldBackfillJournalCursor(false, 0), false);
	assert.equal(shouldBackfillJournalCursor(true, 1), false);
	assert.equal(shouldBackfillJournalCursor(true, 0), true);
	await backfillJournalReadCursor(ALICE_PUB, ALICE_PRIV, DB_KEY, publish);
	assert.equal(published.length, 1);
	assert.equal(published[0].kind, 30079);
});
