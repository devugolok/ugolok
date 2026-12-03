import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { getRuntimeConfig, getRuntimeConfigMeta, loadRuntimeConfig, resetRuntimeConfig } from "../src/domain/settings/runtime-config.js";
import { CONFIG_CACHE_KEY } from "../src/domain/settings/config-cache.js";
import { NOW, clientKeys, makeKey, signText } from "./helpers/signing.js";

const primary = makeKey("primary");
const keys = clientKeys(primary);
const SIGNED = "https://ugolok.tech/config.signed.json";
const FLAT = "https://ugolok.tech/config.json";
const MIRROR = "https://mirror.example/config.signed.json";

function memStorage() {
	const m = new Map();
	return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k), _m: m };
}

function res(body, status = 200) {
	return { ok: status < 300, status, headers: { get: () => null }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)), json: async () => (typeof body === "string" ? JSON.parse(body) : body) };
}

function net(routes) {
	const calls = [];
	return {
		calls,
		impl: async (url) => {
			calls.push(url);
			const r = routes[url];
			if (!r) return res("nf", 404);
			return typeof r === "function" ? r() : r;
		},
	};
}

const config = (extra = {}) => ({ instanceName: "ugolok.tech", relays: ["wss://relay.ugolok.tech"], relayCandidates: { "wss://relay.ugolok.tech": ["wss://relay.ugolok.tech:8443"] }, ...extra });
const base = (storage, fetchImpl, extra = {}) => ({ keys, storage, fetchImpl, audience: "ugolok.tech", now: () => NOW, url: FLAT, signedUrl: SIGNED, staggerMs: 30, totalTimeoutMs: 300, native: false, ...extra });

beforeEach(() => resetRuntimeConfig());

test("подписанный config с origin: плоский не запрашивается, кандидаты попадают в config", async () => {
	const st = memStorage();
	const n = net({ [SIGNED]: res(signText(primary, { config: config() })) });
	const cfg = await loadRuntimeConfig(base(st, n.impl));
	assert.deepEqual(cfg.relayCandidates, { "wss://relay.ugolok.tech": ["wss://relay.ugolok.tech", "wss://relay.ugolok.tech:8443"] });
	assert.equal(getRuntimeConfig(), cfg);
	assert.deepEqual(n.calls, [SIGNED]);
	const m = getRuntimeConfigMeta();
	assert.equal(m.signed, true);
	assert.equal(m.source, "origin");
	assert.equal(m.status, "ok");
	assert.equal(m.seq, 5);
	assert.equal(m.kid, primary.kid);
	assert.ok(st._m.has(CONFIG_CACHE_KEY));
});

test("свежий кэш: сети не ждём, обновление уходит в фон", async () => {
	const st = memStorage();
	await loadRuntimeConfig(base(st, net({ [SIGNED]: res(signText(primary, { config: config() })) }).impl));
	resetRuntimeConfig();
	const bg = [];
	let release;
	const slow = net({ [SIGNED]: () => new Promise((r) => (release = () => r(res(signText(primary, { seq: 6, config: config({ instanceName: "новый" }) }))))) });
	const cfg = await loadRuntimeConfig(base(st, slow.impl, { background: (p) => bg.push(p) }));
	assert.equal(cfg.instanceName, "ugolok.tech");
	assert.equal(getRuntimeConfigMeta().source, "cache");
	assert.equal(bg.length, 1);
	release();
	await Promise.all(bg);
	// кэш обновился, текущая сессия — нет
	assert.equal(getRuntimeConfig().instanceName, "ugolok.tech");
	assert.equal(getRuntimeConfigMeta().pendingRestart, true);
	assert.equal(JSON.parse(st._m.get(CONFIG_CACHE_KEY)).seq, 6);
});

test("подделка на origin, валидное зеркало → берётся зеркало", async () => {
	const st = memStorage();
	const good = signText(primary, { config: config(), configMirrors: [] });
	const bad = good.replace(/"payload": "(.)/, (m, c) => `"payload": "${c === "A" ? "B" : "A"}`);
	const n = net({ [SIGNED]: res(bad), [MIRROR]: res(good) });
	const cfg = await loadRuntimeConfig(base(st, n.impl, { mirrors: [MIRROR] }));
	assert.equal(cfg.relays[0], "wss://relay.ugolok.tech");
	assert.equal(getRuntimeConfigMeta().source, "mirror");
	assert.equal(getRuntimeConfigMeta().host, "mirror.example");
});

test("переходный режим: у origin нет подписанного файла → плоский config.json", async () => {
	const n = net({ [FLAT]: res({ instanceName: "плоский", relays: ["wss://relay.ugolok.tech"] }) });
	const cfg = await loadRuntimeConfig(base(memStorage(), n.impl));
	assert.equal(cfg.instanceName, "плоский");
	assert.equal(getRuntimeConfigMeta().source, "flat");
	assert.equal(getRuntimeConfigMeta().mode, "transitional");
});

test("strict: плоский config.json игнорируется", async () => {
	const n = net({ [FLAT]: res({ instanceName: "плоский" }) });
	const cfg = await loadRuntimeConfig(base(memStorage(), n.impl, { mode: "strict" }));
	assert.deepEqual(cfg, {});
	assert.equal(n.calls.includes(FLAT), false);
	assert.equal(getRuntimeConfigMeta().source, "none");
});

test("сеть лежит: последний хороший из кэша (status error), плоский не нужен", async () => {
	const st = memStorage();
	await loadRuntimeConfig(base(st, net({ [SIGNED]: res(signText(primary, { config: config() })) }).impl));
	resetRuntimeConfig();
	const later = () => NOW + 8 * 3600 * 1000; // кэш уже не «свежий»
	const down = async () => { throw new Error("blocked"); };
	const cfg = await loadRuntimeConfig(base(st, down, { now: later }));
	assert.equal(cfg.relayCandidates["wss://relay.ugolok.tech"][1], "wss://relay.ugolok.tech:8443");
	const m = getRuntimeConfigMeta();
	assert.equal(m.source, "cache");
	assert.equal(m.status, "error");
	assert.equal(m.attempts[0].reason, "network");
});

test("сеть лежит, кэша нет: переходный → плоский (тоже лежит) → пустой config", async () => {
	const down = async () => { throw new Error("blocked"); };
	const cfg = await loadRuntimeConfig(base(memStorage(), down));
	assert.deepEqual(cfg, {});
	assert.equal(getRuntimeConfigMeta().status, "error");
});

test("откат seq: сохранённый 9, на origin 5 → отвергнут, остаётся кэш", async () => {
	const st = memStorage();
	await loadRuntimeConfig(base(st, net({ [SIGNED]: res(signText(primary, { seq: 9, config: config({ instanceName: "девять" }) })) }).impl));
	resetRuntimeConfig();
	const later = () => NOW + 8 * 3600 * 1000;
	const cfg = await loadRuntimeConfig(base(st, net({ [SIGNED]: res(signText(primary, { seq: 5, config: config({ instanceName: "пять" }) })) }).impl, { now: later }));
	assert.equal(cfg.instanceName, "девять");
	assert.equal(getRuntimeConfigMeta().attempts[0].reason, "rollback");
});

test("чужой audience отвергается", async () => {
	const n = net({ [SIGNED]: res(signText(primary, { audience: "test.ugolok.tech", config: config() })), [FLAT]: res({ instanceName: "плоский" }) });
	const cfg = await loadRuntimeConfig(base(memStorage(), n.impl, { mode: "strict" }));
	assert.deepEqual(cfg, {});
	assert.equal(getRuntimeConfigMeta().attempts[0].reason, "audience");
});

test("force: свежий кэш не используется, сеть опрашивается и config применяется сразу", async () => {
	const st = memStorage();
	await loadRuntimeConfig(base(st, net({ [SIGNED]: res(signText(primary, { config: config() })) }).impl));
	resetRuntimeConfig();
	const n = net({ [SIGNED]: res(signText(primary, { seq: 6, config: config({ instanceName: "новый" }) })) });
	const cfg = await loadRuntimeConfig(base(st, n.impl, { force: true }));
	assert.equal(cfg.instanceName, "новый");
	assert.equal(getRuntimeConfigMeta().seq, 6);
});

test("нативная оболочка: вшитое семя без ожидания сети, живое — в фоне", async () => {
	const st = memStorage();
	const seed = "capacitor://localhost/config.signed.json";
	const bg = [];
	const n = net({ [seed]: res(signText(primary, { config: config({ instanceName: "семя" }) })), [MIRROR]: res(signText(primary, { seq: 8, config: config({ instanceName: "живой" }) })) });
	// capacitor:// допустим только для origin-источника; относительный URL в тесте задаём абсолютным
	const cfg = await loadRuntimeConfig(base(st, n.impl, { native: true, signedUrl: seed, url: "capacitor://localhost/config.json", mirrors: [MIRROR], background: (p) => bg.push(p) }));
	assert.equal(cfg.instanceName, "семя");
	assert.equal(getRuntimeConfigMeta().source, "seed");
	await Promise.all(bg);
	assert.equal(JSON.parse(st._m.get(CONFIG_CACHE_KEY)).seq, 8);
	// следующий старт — уже живой из кэша
	resetRuntimeConfig();
	const cfg2 = await loadRuntimeConfig(base(st, n.impl, { native: true, signedUrl: seed, url: "capacitor://localhost/config.json", mirrors: [MIRROR], background: (p) => bg.push(p) }));
	assert.equal(cfg2.instanceName, "живой");
	assert.equal(getRuntimeConfigMeta().source, "cache");
});

test("без вшитых ключей подписанный слой выключен — только плоский config.json, как раньше", async () => {
	const n = net({ [FLAT]: res({ instanceName: "плоский" }), [SIGNED]: res("x") });
	const cfg = await loadRuntimeConfig({ keys: [], fetchImpl: n.impl, url: FLAT });
	assert.equal(cfg.instanceName, "плоский");
	assert.deepEqual(n.calls, [FLAT]);
	assert.equal(getRuntimeConfigMeta().signed, false);
});

test("относительный адрес ./config.json: подписанный файл берётся с адреса страницы (регрессия e2e: «insecure»)", async () => {
	const st = memStorage();
	const n = net({ [SIGNED]: res(signText(primary, { config: config() })) });
	const had = Object.getOwnPropertyDescriptor(globalThis, "location");
	Object.defineProperty(globalThis, "location", { value: { href: "https://ugolok.tech/", origin: "https://ugolok.tech", hostname: "ugolok.tech" }, configurable: true });
	try {
		const cfg = await loadRuntimeConfig({ ...base(st, n.impl), url: "./config.json", signedUrl: undefined });
		assert.equal(cfg.instanceName, "ugolok.tech");
		assert.deepEqual(n.calls, [SIGNED]);
		assert.equal(getRuntimeConfigMeta().source, "origin");
	} finally {
		if (had) Object.defineProperty(globalThis, "location", had);
		else delete globalThis.location;
	}
});

test("свежий кэш + сеть не отвечает: в фоне статус честно становится error, параллельные обходы не плодятся", async () => {
	const st = memStorage();
	await loadRuntimeConfig(base(st, net({ [SIGNED]: res(signText(primary, { config: config() })) }).impl));
	resetRuntimeConfig();
	const bg = [];
	let calls = 0;
	let fail;
	const dead = () => {
		calls++;
		return new Promise((_, reject) => (fail = () => reject(new Error("offline"))));
	};
	await loadRuntimeConfig(base(st, dead, { background: (p) => bg.push(p) }));
	assert.equal(getRuntimeConfigMeta().status, "ok");
	await loadRuntimeConfig(base(st, dead, { background: (p) => bg.push(p) })); // второй вызов, пока первый обход идёт
	assert.equal(calls, 1, "один обход сети на оба вызова");
	fail();
	await Promise.all(bg);
	assert.equal(getRuntimeConfigMeta().status, "error");
	assert.equal(getRuntimeConfigMeta().source, "cache");
});
