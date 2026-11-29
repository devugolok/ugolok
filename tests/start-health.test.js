import { test } from "node:test";
import assert from "node:assert/strict";
import { SLOW_MS, rowFromProbe, deriveStartStatus } from "../src/ui/signals/start-health-core.js";
import { startHealth, measureStartHealth, cancelStartHealth } from "../src/ui/signals/start-health.js";

test("порог «медленно» — 500 мс (не 50/150)", () => {
	assert.equal(SLOW_MS, 500);
	assert.deepEqual(rowFromProbe({ ok: true, ms: 42 }), { status: "ok", ms: 42 });
	assert.deepEqual(rowFromProbe({ ok: true, ms: 500 }), { status: "ok", ms: 500 });
	assert.deepEqual(rowFromProbe({ ok: true, ms: 501 }), { status: "slow", ms: 501 });
	assert.deepEqual(rowFromProbe({ ok: false, ms: null }), { status: "bad", ms: null });
	assert.deepEqual(rowFromProbe(undefined), { status: "bad", ms: null });
});

const ok = (ms) => ({ status: "ok", ms });
test("deriveStartStatus: одна строка на всю страницу", () => {
	const later = { status: "later" };
	assert.equal(deriveStartStatus({ relay: ok(40), blossom: ok(90), turn: later }), "good");
	assert.equal(deriveStartStatus({ relay: { status: "idle" }, blossom: { status: "idle" }, turn: later }), "idle");
	assert.equal(deriveStartStatus({ relay: { status: "checking" }, blossom: ok(90), turn: later }), "checking");
	assert.equal(deriveStartStatus({ relay: { status: "slow", ms: 900 }, blossom: ok(90), turn: later }), "slow");
	assert.equal(deriveStartStatus({ relay: ok(40), blossom: { status: "slow", ms: 2000 }, turn: later }), "slow");
	assert.equal(deriveStartStatus({ relay: { status: "bad" }, blossom: ok(90), turn: later }), "bad");
	assert.equal(deriveStartStatus({ relay: ok(40), blossom: { status: "bad" }, turn: later }), "files");
	assert.equal(deriveStartStatus({ relay: ok(40), blossom: ok(90), turn: { status: "bad" } }), "calls");
	// самое тяжёлое побеждает
	assert.equal(deriveStartStatus({ relay: { status: "bad" }, blossom: { status: "bad" }, turn: { status: "bad" } }), "bad");
});

test("measureStartHealth: один проход, без таймеров; результат в сигнале", async () => {
	const calls = { relay: 0, blossom: 0 };
	const seen = [];
	const unsub = startHealth.subscribe((v) => seen.push(v.relay.status));
	const probes = {
		relay: async () => (calls.relay++, { ok: true, ms: 42 }),
		blossom: async () => (calls.blossom++, { ok: true, ms: 700 }),
	};
	const res = await measureStartHealth({ probes, loadConfig: async () => {} });
	unsub();
	assert.deepEqual(res.relay, { status: "ok", ms: 42 });
	assert.deepEqual(res.blossom, { status: "slow", ms: 700 });
	assert.equal(res.turn.status, "later");
	assert.deepEqual(calls, { relay: 1, blossom: 3 });
	assert.ok(seen.includes("checking"));
	await new Promise((r) => setTimeout(r, 50));
	assert.deepEqual(calls, { relay: 1, blossom: 3 }, "после замера фоновых проб нет");
});

test("measureStartHealth: провал — одна повторная попытка, потом «нет соединения»", async () => {
	let n = 0;
	const res = await measureStartHealth({ probes: { relay: async () => (n++, { ok: false, ms: null }), blossom: async () => ({ ok: true, ms: 10 }) }, loadConfig: async () => {} });
	assert.equal(n, 2);
	assert.equal(res.relay.status, "bad");
	assert.equal(deriveStartStatus(res), "bad");
});

test("NAY-91: холодный замер Blossom медленный, тёплый повтор быстрый — плашка не slow", async () => {
	let n = 0;
	const res = await measureStartHealth({
		probes: {
			relay: async () => ({ ok: true, ms: 220 }),
			blossom: async () => (n++, n < 3 ? { ok: true, ms: 1200 } : { ok: true, ms: 240 }),
		},
		loadConfig: async () => {},
	});
	assert.equal(res.blossom.status, "ok");
	assert.equal(res.blossom.ms, 240);
	assert.equal(res.relay.status, "ok");
	assert.equal(deriveStartStatus(res), "good");
	assert.equal(n, 3);
});

test("NAY-91: устойчиво медленный Blossom остаётся slow", async () => {
	let n = 0;
	const res = await measureStartHealth({
		probes: {
			relay: async () => ({ ok: true, ms: 40 }),
			blossom: async () => (n++, { ok: true, ms: 900 }),
		},
		loadConfig: async () => {},
	});
	assert.equal(res.blossom.status, "slow");
	assert.equal(res.blossom.ms, 900);
	assert.equal(deriveStartStatus(res), "slow");
	assert.ok(n >= 2 && n <= 3);
});

test("measureStartHealth: устаревший замер не перезаписывает новый", async () => {
	let release;
	const gate = new Promise((r) => (release = r));
	const slow = measureStartHealth({ probes: { relay: async () => (await gate, { ok: true, ms: 1 }), blossom: async () => ({ ok: true, ms: 1 }) }, loadConfig: async () => {} });
	await new Promise((r) => setTimeout(r, 5));
	const fresh = await measureStartHealth({ probes: { relay: async () => ({ ok: true, ms: 77 }), blossom: async () => ({ ok: true, ms: 78 }) }, loadConfig: async () => {} });
	release();
	await slow;
	assert.equal(fresh.relay.ms, 77);
	assert.equal(startHealth.value.relay.ms, 77);
	cancelStartHealth();
});
