// Relay и TURN в панели статуса — тот же гистерезис, что Blossom (87741ef):
// на медленном канале прод на миг показывал «сервис недоступен», хотя всё работало.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initialHealthState, applyProbeResult, needsQuickRecheck } from "../src/ui/components/service-health-state.js";
import { probeRelay, RELAY_PROBE_TIMEOUT_MS, ICE_PROBE_TIMEOUT_MS } from "../src/core/transport/endpoint-health.js";
import { noteRelayFrame, isRelayLive, normalizeRelayUrl, RELAY_LIVE_MS, _resetRelayActivityForTests } from "../src/core/transport/relay-activity.js";
import { createRelayConnection } from "../src/core/transport/relay-pool.js";

const savedWs = globalThis.WebSocket;
afterEach(() => {
	globalThis.WebSocket = savedWs;
	_resetRelayActivityForTests();
});

test("relay/turn: провал пробы при живом сокете — остаётся ok, счётчик не растёт", () => {
	let s = applyProbeResult(initialHealthState(), { ok: true, ms: 140 }, { failThreshold: 2 });
	for (let i = 0; i < 5; i++) s = applyProbeResult(s, { ok: false, ms: null }, { failThreshold: 2, alive: true });
	assert.deepEqual(s, { status: "ok", ms: 140, fails: 0 });
	assert.equal(needsQuickRecheck(s, { failThreshold: 2 }), false);
	// До первого ответа пробы: живой сокет — уже «доступен» (без цифры задержки).
	assert.deepEqual(applyProbeResult(initialHealthState(), null, { failThreshold: 2, alive: true }), { status: "ok", ms: null, fails: 0 });
	// Из «недоступен» живой трафик возвращает в ok.
	const bad = { status: "bad", ms: null, fails: 2 };
	assert.deepEqual(applyProbeResult(bad, { ok: false }, { failThreshold: 2, alive: true }), { status: "ok", ms: null, fails: 0 });
});

test("relay/turn: без живого трафика — «недоступен» только со второго провала подряд", () => {
	let s = applyProbeResult(initialHealthState(), { ok: true, ms: 90 }, { failThreshold: 2 });
	s = applyProbeResult(s, { ok: false }, { failThreshold: 2, alive: false });
	assert.equal(s.status, "ok");
	assert.equal(needsQuickRecheck(s, { failThreshold: 2 }), true);
	s = applyProbeResult(s, { ok: false }, { failThreshold: 2, alive: false });
	assert.equal(s.status, "bad");
});

test("relay-activity: кадр делает relay живым на RELAY_LIVE_MS, закрытый сокет — нет", () => {
	assert.equal(isRelayLive("wss://relay.test"), false);
	noteRelayFrame("wss://Relay.test/", 1000);
	assert.equal(normalizeRelayUrl("wss://Relay.test/"), "wss://relay.test");
	assert.equal(isRelayLive("wss://relay.test", { now: 1000 + RELAY_LIVE_MS }), true);
	assert.equal(isRelayLive("wss://relay.test", { now: 1001 + RELAY_LIVE_MS }), false);
	assert.equal(isRelayLive("wss://relay.test", { now: 2000, state: "subscribed" }), true);
	assert.equal(isRelayLive("wss://relay.test", { now: 2000, state: "disconnected" }), false);
	assert.ok(RELAY_LIVE_MS > 25_000, "окно больше интервала heartbeat");
});

test("relay-pool: входящий кадр отмечается в relay-activity", () => {
	let sock;
	class FakeWs {
		constructor(url) {
			this.url = url;
			sock = this;
		}
		send() {}
		close() {}
	}
	const conn = createRelayConnection("wss://live.test", { WebSocketImpl: FakeWs, autoReconnect: false, heartbeatIntervalMs: 0 });
	conn.connect();
	sock.onopen?.();
	assert.equal(isRelayLive("wss://live.test"), false);
	sock.onmessage({ data: JSON.stringify(["EOSE", "s1"]) });
	assert.equal(isRelayLive("wss://live.test"), true);
	conn.close?.();
});

test("probeRelay: таймаут панели 8 с передаётся (по умолчанию для виджета входа — прежние 4 с)", async () => {
	assert.equal(RELAY_PROBE_TIMEOUT_MS, 8000);
	assert.equal(ICE_PROBE_TIMEOUT_MS, 8000);
	globalThis.WebSocket = class {
		close() {}
	}; // никогда не открывается
	const t0 = Date.now();
	const r = await probeRelay("wss://slow.test", { timeoutMs: 50 });
	assert.equal(r.ok, false);
	assert.ok(Date.now() - t0 >= 45);
});

test("панель статуса: relay и TURN — порог 2, 8 с; relay — только ручной замер, с живым сокетом не краснеет", () => {
	const src = (readFileSync(new URL("../src/ui/signals/service-health.js", import.meta.url), "utf8") + readFileSync(new URL("../src/ui/signals/service-health-core.js", import.meta.url), "utf8"));
	assert.match(src, /probeRelay\(transportUrlFor\(endpoints\.relayUrl\), \{ timeoutMs: RELAY_PROBE_TIMEOUT_MS \}\)/);
	// Решение пользователя 2026-10-22: фоновых проб relay нет (manual), статус между замерами — по сокету.
	assert.match(src, /startHealthRunner\("relay"[\s\S]*?failThreshold: DEFAULT_FAIL_THRESHOLD,\s*manual: true,\s*observe: relayObserve,\s*isAlive: relayAlive/);
	assert.match(src, /probeIce\(resolved\.iceServers \?\? resolved, \{ timeoutMs: ICE_PROBE_TIMEOUT_MS \}\)/);
	assert.match(src, /onTurnAuthKeyChange, \{ failThreshold: DEFAULT_FAIL_THRESHOLD, isBusy: \(\) => isBlossomBusy\(\) \|\| isCallActive\(\) \}/);
	assert.match(src, /alive: Boolean\(options\.isAlive\?\.\(\)\)/);
});
