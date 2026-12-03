import "fake-indexeddb/auto";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { notifyShareReceived, SHARE_NOTIFY_MAX_AGE_S } from "../src/ui/signals/transport/share-notify.js";
import { listJournalEntries } from "../src/domain/notifications/journal.js";
import { profiles } from "../src/ui/signals/contacts.js";
import { applyNavTarget } from "../src/ui/signals/notification-nav.js";
import { place } from "../src/ui/signals/place.js";
import { resolveNotificationLevel } from "../src/domain/notifications/notifier.js";
import { DEFAULT_SETTINGS } from "../src/domain/settings/ui-settings.js";

const OWNER = bytesToHex(getPublicKey(new Uint8Array(32).fill(5)));
const SENDER = bytesToHex(getPublicKey(new Uint8Array(32).fill(7)));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const NOW = 1_800_000_000;

function fakeBackend() {
	const popups = [];
	let sounds = 0;
	return { popups, get sounds() { return sounds; }, showPopup: (title, body, onClick) => popups.push({ title, body, onClick }), playSound: () => { sounds += 1; } };
}

before(async () => {
	await db.open();
	profiles.value = { [SENDER]: { name: "Ирина" } };
});

test("свежая доля: запись в журнале «files» + тост с именем папки", async () => {
	const backend = fakeBackend();
	const level = await notifyShareReceived(OWNER, DB_KEY, { pubkey: SENDER, created_at: NOW - 60 }, { name: "Отпуск" }, { backend, fetch: async () => [], nowSec: NOW });
	assert.equal(level, "popup");
	assert.equal(backend.popups.length, 1);
	assert.match(backend.popups[0].title, /Отпуск/);
	assert.match(backend.popups[0].body, /Ирина/);
	const entries = await listJournalEntries(OWNER, DB_KEY);
	const entry = entries.find((e) => e.category === "files");
	assert.ok(entry, "запись в журнале есть");
	assert.equal(entry.titleKey, "journal.sharedFolderTitle");
	assert.deepEqual(entry.titleParams, { folder: "Отпуск" });
	assert.deepEqual(entry.navTarget, { screen: "files" });
	assert.ok(!entry.read, "запись непрочитана — это и есть значок в меню");
	assert.equal(entry.occurredAt, (NOW - 60) * 1000);
});

test("старая доля (старше недели) не шумит и не пишется", async () => {
	const backend = fakeBackend();
	const before = (await listJournalEntries(OWNER, DB_KEY)).length;
	const r = await notifyShareReceived(OWNER, DB_KEY, { pubkey: SENDER, created_at: NOW - SHARE_NOTIFY_MAX_AGE_S - 10 }, { name: "Старое" }, { backend, fetch: async () => [], nowSec: NOW });
	assert.equal(r, "skipped");
	assert.equal(backend.popups.length, 0);
	assert.equal((await listJournalEntries(OWNER, DB_KEY)).length, before);
});

test("уведомления выключены целиком — ни тоста, ни записи", async () => {
	const settings = { ...DEFAULT_SETTINGS, notifications: { ...DEFAULT_SETTINGS.notifications, enabled: false } };
	assert.equal(resolveNotificationLevel(settings, "files", null), "off");
	assert.equal(resolveNotificationLevel(DEFAULT_SETTINGS, "files", null), "popup");
});

test("клик по уведомлению ведёт в «Файлы»", () => {
	applyNavTarget({ screen: "files" });
	assert.equal(place.value.kind, "storage");
});
