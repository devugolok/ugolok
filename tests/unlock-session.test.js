import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import {
	saveUnlockSession,
	resumeUnlockSession,
	revokeUnlockSession,
	noteUnlockActivity,
	flushUnlockActivity,
	UNLOCK_IDLE_MS,
	UNLOCK_REVOKED_STORAGE_KEY,
} from "../src/core/crypto/unlock-session.js";

class MemStorage {
	constructor() {
		this.map = new Map();
	}
	getItem(key) {
		return this.map.has(key) ? this.map.get(key) : null;
	}
	setItem(key, value) {
		this.map.set(key, String(value));
	}
	removeItem(key) {
		this.map.delete(key);
	}
	clear() {
		this.map.clear();
	}
}

const storage = new MemStorage();
const KEY = new Uint8Array(32).fill(7);

before(async () => {
	globalThis.localStorage = storage;
	await db.open();
});

beforeEach(async () => {
	await revokeUnlockSession();
	storage.clear();
	await db.table("unlockSession").clear();
	await db.table("keystore").clear();
});

after(() => {
	db.close();
});

test("повторный заход внутри 24 часов возвращает тот же ключ и не пишет его в keystore", async () => {
	const t0 = 1_700_000_000_000;
	await db.table("keystore").put({ id: "acc", login: "anna", ciphertext: new Uint8Array([1, 2, 3]) });
	await saveUnlockSession("acc", "anna", KEY, t0);
	const session = await resumeUnlockSession(t0 + 60 * 60 * 1000);
	assert.equal(session.id, "acc");
	assert.equal(session.login, "anna");
	assert.deepEqual(session.key, KEY);
	const ks = await db.table("keystore").get("acc");
	assert.deepEqual(new Uint8Array(ks.ciphertext), new Uint8Array([1, 2, 3]));
	assert.equal(ks.key, undefined);
	assert.equal(ks.sessionKey, undefined);
});

test("ровно 24 часа ещё действует, на миллисекунду позже сессия стирается", async () => {
	const t0 = 1_700_000_000_000;
	await db.table("keystore").put({ id: "acc", login: "anna", ciphertext: new Uint8Array([1]) });
	await saveUnlockSession("acc", "anna", KEY, t0);
	const still = await resumeUnlockSession(t0 + UNLOCK_IDLE_MS);
	assert.equal(still.id, "acc");
	await saveUnlockSession("acc", "anna", KEY, t0);
	const gone = await resumeUnlockSession(t0 + UNLOCK_IDLE_MS + 1);
	assert.equal(gone, null);
	assert.equal(await db.table("unlockSession").get("acc"), undefined);
});

test("сессия без записи аккаунта не поднимается", async () => {
	const t0 = 1_700_000_000_000;
	await saveUnlockSession("ghost", "anna", KEY, t0);
	assert.equal(await resumeUnlockSession(t0 + 1000), null);
	assert.equal(await db.table("unlockSession").get("ghost"), undefined);
});

test("метка отзыва гасит сессию, даже если строка ещё на диске", async () => {
	const t0 = 1_700_000_000_000;
	await saveUnlockSession("acc", "anna", KEY, t0);
	storage.setItem(UNLOCK_REVOKED_STORAGE_KEY, String(t0 + 10));
	const session = await resumeUnlockSession(t0 + 20);
	assert.equal(session, null);
	assert.equal(await db.table("unlockSession").get("acc"), undefined);
});

test("новый вход после выхода снова открывается без пароля", async () => {
	const t0 = 1_700_000_000_000;
	await db.table("keystore").put({ id: "acc", login: "anna", ciphertext: new Uint8Array([1]) });
	await saveUnlockSession("acc", "anna", KEY, t0);
	await revokeUnlockSession("acc", t0 + 10);
	await saveUnlockSession("acc", "anna", KEY, t0 + 20);
	const session = await resumeUnlockSession(t0 + 30);
	assert.equal(session.id, "acc");
	assert.deepEqual(session.key, KEY);
});

test("вход во второй аккаунт стирает сессию первого", async () => {
	const t0 = 1_700_000_000_000;
	await saveUnlockSession("a", "anna", KEY, t0);
	await saveUnlockSession("b", "bob", new Uint8Array(32).fill(4), t0 + 1);
	assert.equal(await db.table("unlockSession").count(), 1);
	assert.equal((await db.table("unlockSession").get("b")).login, "bob");
	assert.equal(await db.table("unlockSession").get("a"), undefined);
});

test("активность реже раза в минуту копится и сбрасывается при закрытии вкладки", async () => {
	const t0 = 1_700_000_000_000;
	await saveUnlockSession("acc", "anna", KEY, t0);
	await noteUnlockActivity(t0 + 1000);
	assert.equal((await db.table("unlockSession").get("acc")).touchedAt, t0);
	await flushUnlockActivity();
	assert.equal((await db.table("unlockSession").get("acc")).touchedAt, t0 + 1000);
});

test("после отзыва чужая вкладка не записывает ключ обратно", async () => {
	const t0 = 1_700_000_000_000;
	await saveUnlockSession("acc", "anna", KEY, t0);
	storage.setItem(UNLOCK_REVOKED_STORAGE_KEY, String(t0 + 10));
	await noteUnlockActivity(t0 + 70_000);
	assert.equal((await db.table("unlockSession").get("acc")).touchedAt, t0);
});

test("выход без аккаунта не ставит метку отзыва", async () => {
	const t0 = 1_700_000_000_000;
	await db.table("keystore").put({ id: "acc", login: "anna", ciphertext: new Uint8Array([1]) });
	await saveUnlockSession("acc", "anna", KEY, t0);
	await revokeUnlockSession(undefined, t0 + 10);
	assert.equal(storage.getItem(UNLOCK_REVOKED_STORAGE_KEY), null);
	const session = await resumeUnlockSession(t0 + 20);
	assert.equal(session.id, "acc");
});
