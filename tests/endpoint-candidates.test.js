import { test } from "node:test";
import assert from "node:assert/strict";
import { createEndpointRegistry, sanitizeCandidateMap, parseCandidateUrl, cooldownMs, COOLDOWN_MAX_MS, ENDPOINT_HEALTH_KEY } from "../src/core/transport/endpoint-candidates.js";

const P = "wss://relay.ugolok.tech";
const B1 = "wss://relay.ugolok.tech:8443";
const B2 = "wss://backup.example.org/relay";

function memStorage() {
	const m = new Map();
	return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), _m: m };
}

function setup({ list = [P, B1, B2], storage = memStorage(), t = { v: 1_000_000 } } = {}) {
	const reg = createEndpointRegistry({ storage, now: () => t.v });
	reg.setSource((key) => (key === P ? list : undefined));
	return { reg, storage, t };
}

test("parseCandidateUrl: только ws/wss, без логина и фрагмента, без хвостового слэша", () => {
	assert.equal(parseCandidateUrl("wss://a.b/"), "wss://a.b");
	assert.equal(parseCandidateUrl(" wss://a.b:8443 "), "wss://a.b:8443");
	assert.equal(parseCandidateUrl("https://a.b"), null);
	assert.equal(parseCandidateUrl("javascript:alert(1)"), null);
	assert.equal(parseCandidateUrl("wss://u:p@a.b"), null);
	assert.equal(parseCandidateUrl("wss://a.b/#x"), null);
	assert.equal(parseCandidateUrl(42), null);
});

test("sanitizeCandidateMap: канонический первым, дубли и мусор отброшены, не больше 6", () => {
	const out = sanitizeCandidateMap({
		"WSS://Relay.Ugolok.Tech/": [B1, B1.toUpperCase(), "http://bad", 5, B2, P],
		"wss://solo.example": ["wss://solo.example"],
		"not a url": ["wss://x.y"],
		"wss://many.example": Array.from({ length: 20 }, (_, i) => `wss://h${i}.example`),
	});
	assert.deepEqual(Object.keys(out).sort(), ["wss://many.example", "wss://relay.ugolok.tech"]);
	assert.equal(out["wss://relay.ugolok.tech"][0], "wss://relay.ugolok.tech");
	assert.equal(out["wss://relay.ugolok.tech"].length, 3);
	assert.equal(out["wss://many.example"].length, 6);
	assert.deepEqual(sanitizeCandidateMap(null), {});
	assert.deepEqual(sanitizeCandidateMap([1]), {});
});

test("cooldownMs: 30 с · 2^(n-1) с потолком", () => {
	assert.equal(cooldownMs(0), 0);
	assert.equal(cooldownMs(1), 30_000);
	assert.equal(cooldownMs(2), 60_000);
	assert.equal(cooldownMs(30), COOLDOWN_MAX_MS);
});

test("selectorFor: без списка или с одним адресом — null (поведение как раньше)", () => {
	const reg = createEndpointRegistry({ storage: memStorage() });
	assert.equal(reg.selectorFor(P), null);
	reg.setSource(() => [P]);
	assert.equal(reg.selectorFor(P), null);
});

test("pick: основной первым, при сбое — следующий; канонический возвращается в исходной записи", () => {
	const { reg } = setup();
	const sel = reg.selectorFor("wss://relay.ugolok.tech");
	const cycle = new Set();
	assert.equal(sel.pick(cycle), P);
	sel.reportFail(P, "timeout");
	assert.equal(sel.hasUntried(cycle), true);
	assert.equal(sel.pick(cycle), B1);
	sel.reportFail(B1, "timeout");
	assert.equal(sel.pick(cycle), B2);
	sel.reportOk(B2, 120);
	assert.equal(sel.snapshot().via, "wss://backup.example.org/relay");
});

test("пауза упавшего: пока она идёт, его пропускают; после ok запасного запомнен как рабочий", () => {
	const { reg, t } = setup();
	const sel = reg.selectorFor(P);
	const c1 = new Set();
	sel.pick(c1);
	sel.reportFail(P, "timeout");
	sel.pick(c1);
	sel.reportOk(B1, 90);
	// новый круг (новое соединение / переподключение рабочего): основной на паузе
	assert.equal(sel.pick(new Set()), B1);
	t.v += 31_000; // пауза P кончилась, но у него были сбои — после «чистых»
	assert.equal(sel.pick(new Set()), B1);
});

test("полный круг без успеха: начинается заново; все на паузе — берём того, у кого она кончается раньше", () => {
	const { reg, t } = setup({ list: [P, B1] });
	const sel = reg.selectorFor(P);
	const cycle = new Set();
	assert.equal(sel.pick(cycle), P);
	sel.reportFail(P, "x");
	assert.equal(sel.pick(cycle), B1);
	t.v += 5_000;
	sel.reportFail(B1, "x");
	assert.equal(sel.hasUntried(cycle), false);
	assert.equal(sel.pick(cycle), P); // P: failedUntil раньше
});

test("сбой без сети (navigator.onLine=false) память не портит", () => {
	const { reg } = setup();
	const sel = reg.selectorFor(P);
	const prev = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
	try {
		sel.reportFail(P, "timeout");
	} finally {
		if (prev) Object.defineProperty(globalThis, "navigator", prev);
		else delete globalThis.navigator;
	}
	assert.equal(sel.snapshot().candidates[0].fails, 0);
});

test("память переживает перезапуск (localStorage) и устаревает через сутки", () => {
	const { reg, storage, t } = setup();
	const sel = reg.selectorFor(P);
	sel.pick(new Set());
	sel.reportFail(P, "timeout");
	assert.ok(storage.getItem(ENDPOINT_HEALTH_KEY));
	const reg2 = createEndpointRegistry({ storage, now: () => t.v + 1000 });
	reg2.setSource(() => [P, B1]);
	assert.equal(reg2.selectorFor(P).pick(new Set()), B1); // P ещё на паузе
	const reg3 = createEndpointRegistry({ storage, now: () => t.v + 25 * 3600_000 });
	reg3.setSource(() => [P, B1]);
	assert.equal(reg3.selectorFor(P).pick(new Set()), P); // запись протухла
});

test("битая память не ломает выбор", () => {
	const storage = memStorage();
	storage.setItem(ENDPOINT_HEALTH_KEY, "{not json");
	const reg = createEndpointRegistry({ storage });
	reg.setSource(() => [P, B1]);
	assert.equal(reg.selectorFor(P).pick(new Set()), P);
});

test("noteProbe: основной вернулся после двух удачных проб подряд; неудача обнуляет серию", () => {
	const { reg } = setup({ list: [P, B1] });
	const sel = reg.selectorFor(P);
	const cycle = new Set();
	sel.pick(cycle);
	sel.reportFail(P, "x");
	sel.pick(cycle);
	sel.reportOk(B1, 50);
	assert.equal(sel.onBackup(), true);
	sel.noteProbe(true);
	sel.noteProbe(false);
	sel.noteProbe(true);
	assert.equal(sel.pick(new Set()), B1); // серия сброшена, P ещё на паузе
	sel.noteProbe(true);
	assert.equal(sel.pick(new Set()), P);
});

test("reprobeOnce: проверяет основной только у тех, кто сидит на запасном", async () => {
	const { reg } = setup({ list: [P, B1] });
	const sel = reg.selectorFor(P);
	const probed = [];
	const probe = async (url) => (probed.push(url), { ok: true });
	await reg.reprobeOnce(probe);
	assert.deepEqual(probed, []); // на основном — холостой тик
	sel.pick(new Set());
	sel.reportFail(P, "x");
	sel.pick(new Set());
	sel.reportOk(B1, 1);
	await reg.reprobeOnce(probe);
	await reg.reprobeOnce(probe);
	assert.deepEqual(probed, [P, P]);
	assert.equal(sel.pick(new Set()), P);
});

test("resetMemory: забывает всё; subscribe получает уведомления", () => {
	const { reg } = setup({ list: [P, B1] });
	let n = 0;
	reg.subscribe(() => n++);
	const sel = reg.selectorFor(P);
	sel.pick(new Set());
	sel.reportFail(P, "x");
	assert.ok(n > 0);
	reg.resetMemory();
	assert.equal(reg.selectorFor(P).pick(new Set()), P);
});

test("snapshot: состояния адресов для диагностики", () => {
	const { reg } = setup({ list: [P, B1] });
	const sel = reg.selectorFor(P);
	const c = new Set();
	sel.pick(c);
	sel.reportFail(P, "connect-timeout");
	sel.pick(c);
	sel.reportOk(B1, 77);
	const snap = sel.snapshot();
	assert.equal(snap.candidates[0].state, "cooldown");
	assert.equal(snap.candidates[0].primary, true);
	assert.equal(snap.candidates[0].lastReason, "connect-timeout");
	assert.equal(snap.candidates[1].state, "active");
	assert.equal(snap.candidates[1].lastMs, 77);
});
