import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_CACHE_KEY, REVOKED_KEY, TIME_HIGH_KEY, addRevoked, bumpTimeHigh, commitVerified, effectiveNow, lastSeq, loadCached, readCache, readTimeHigh, saveCache } from "../src/domain/settings/config-cache.js";
import { verifySignedConfig } from "../src/domain/settings/signed-config.js";
import { NOW, clientKeys, makeKey, signText } from "./helpers/signing.js";

function memStorage(initial = {}) {
	const m = new Map(Object.entries(initial));
	return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k), _m: m };
}

const primary = makeKey("primary");
const backup = makeKey("backup");
const keys = clientKeys(primary, backup);

async function accept(storage, text, via = "origin", now = NOW) {
	const res = await verifySignedConfig(text, { keys, now, audience: "ugolok.tech" });
	assert.equal(res.ok, true);
	commitVerified(text, res, via, storage, { keys, now });
	return res;
}

test("кэш: сохранение, перепроверка, seq", async () => {
	const st = memStorage();
	assert.equal(await loadCached({ keys, audience: "ugolok.tech", storage: st, now: NOW }), null);
	await accept(st, signText(primary, { seq: 7 }));
	assert.equal(lastSeq(st), 7);
	const cached = await loadCached({ keys, audience: "ugolok.tech", storage: st, now: NOW });
	assert.equal(cached.res.meta.seq, 7);
	assert.equal(cached.fresh, true);
	assert.equal(cached.via, "origin");
	// через 7 часов — уже не «свежий», но годный
	const later = await loadCached({ keys, audience: "ugolok.tech", storage: st, now: NOW + 7 * 3600 * 1000 });
	assert.equal(later.fresh, false);
	assert.equal(later.res.ok, true);
});

test("кэш перепроверяется: отозванный ключ, чужой audience, мусор в хранилище", async () => {
	const st = memStorage();
	await accept(st, signText(primary));
	addRevoked([primary.kid], st);
	assert.equal(await loadCached({ keys, audience: "ugolok.tech", storage: st, now: NOW }), null);
	assert.equal(await loadCached({ keys: clientKeys(backup), audience: "ugolok.tech", storage: memStorage({ [CONFIG_CACHE_KEY]: JSON.stringify({ envelope: signText(primary), seq: 5, verifiedAt: NOW }) }), now: NOW }), null);
	const st2 = memStorage();
	await accept(st2, signText(primary));
	assert.equal(await loadCached({ keys, audience: "test.ugolok.tech", storage: st2, now: NOW }), null);
	assert.equal(readCache(memStorage({ [CONFIG_CACHE_KEY]: "{oops" })), null);
	assert.equal(readCache(memStorage({ [CONFIG_CACHE_KEY]: JSON.stringify({ envelope: 1 }) })), null);
});

test("timeHigh не откатывается; часы назад не воскрешают истёкший конфиг", async () => {
	const st = memStorage();
	assert.equal(bumpTimeHigh(1000, st), 1000);
	assert.equal(bumpTimeHigh(500, st), 1000);
	assert.equal(readTimeHigh(st), 1000);
	assert.equal(bumpTimeHigh(NaN, st), 1000);
	assert.equal(effectiveNow(st, 10), 1000);
	assert.equal(effectiveNow(st, 5000), 5000);
	// часы устройства не поднимают отметку
	assert.equal(readTimeHigh(st), 1000);
	// конфиг истёк за grace при «честном» времени; часы откатили назад, но отметка (issuedAt нового) держит
	const st2 = memStorage();
	const sec = Math.floor(NOW / 1000);
	const issued = sec - 200 * 86400;
	await accept(st2, signText(primary, { issuedAt: issued, expiresAt: issued + 60 * 86400 }), "origin", issued * 1000 + 1000);
	bumpTimeHigh(NOW, st2); // увидели Date того же origin
	const rolledBack = await loadCached({ keys, audience: "ugolok.tech", storage: st2, now: issued * 1000 + 2000 });
	assert.equal(rolledBack, null);
});

test("отзыв: запоминается только при подписи backup; backup отозвать нельзя", async () => {
	const st = memStorage();
	await accept(st, signText(primary, { seq: 6, revokedKids: [primary.kid] }));
	assert.deepEqual(JSON.parse(st._m.get(REVOKED_KEY) ?? "[]"), []);
	await accept(st, signText(backup, { seq: 7, revokedKids: [primary.kid, backup.kid, "nothex"] }));
	assert.deepEqual(JSON.parse(st._m.get(REVOKED_KEY)), [primary.kid]);
	assert.ok(st._m.has(TIME_HIGH_KEY));
});

test("хранилище недоступно или бросает — без исключений", async () => {
	const boom = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); }, removeItem() { throw new Error("x"); } };
	assert.equal(saveCache("x", { seq: 1 }, "origin", boom), false);
	assert.equal(readCache(boom), null);
	assert.equal(readTimeHigh(boom), 0);
	assert.equal(await loadCached({ keys, audience: "a", storage: boom }), null);
	assert.deepEqual(addRevoked([primary.kid], boom), []);
});
