// Быстрое восстановление (ревью архитектуры, п. 4): после «связь вернулась» (online / возврат из
// фона) пул не ждёт своей паузы переподключения (до 30 с) и пульса (до 35 с) — resumeTransport
// будит relay сразу. Здесь — настоящий transport.js в отдельном процессе с fake-relay по WebSocket.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createFakeRelay } from "./fake-relay.js";
import { createWsBridge } from "./ws-bridge.js";
import { spawnDevice } from "./scenario.js";

const PRIV_HEX = bytesToHex(new Uint8Array(32).fill(43));

async function freePort() {
	const probe = createWsBridge(createFakeRelay({ onDeliver: () => {} }), { port: 0 });
	const { port } = await probe.start();
	await probe.stop();
	return port;
}

function startRelayOn(port) {
	let bridge;
	const relay = createFakeRelay({ onDeliver: (connId, msg) => bridge.deliver(connId, msg) });
	bridge = createWsBridge(relay, { port });
	const pump = setInterval(() => relay.flushAll(), 5);
	return { relay, bridge, stopPump: () => clearInterval(pump) };
}

async function waitFor(fn, timeoutMs, stepMs = 50) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		last = await fn();
		if (last) return last;
		await new Promise((r) => setTimeout(r, stepMs));
	}
	return last;
}

test("resume без входа — ничего не делает", { timeout: 30000 }, async (t) => {
	const device = spawnDevice();
	t.after(() => device.kill());
	await device.call("init", { privKeyHex: PRIV_HEX, relayUrl: "ws://127.0.0.1:9" });
	assert.equal((await device.call("resume")).result, "idle");
});

test("resume при незавершённом входе — вход доводится сразу, не по таймеру повтора", { timeout: 90000 }, async (t) => {
	const port = await freePort();
	const device = spawnDevice();
	let relay = null;
	t.after(async () => {
		device.kill();
		relay?.stopPump();
		await relay?.bridge.stop();
	});
	await device.call("init", { privKeyHex: PRIV_HEX, relayUrl: `ws://127.0.0.1:${port}` });
	assert.equal((await device.call("tryConnect")).ok, false, "relay молчит — вход падает по сроку");
	relay = startRelayOn(port);
	await relay.bridge.start();
	assert.equal((await device.call("resume", { reason: "online" })).result, "login");
	const ok = await waitFor(async () => (await device.call("publishProbe", { text: "после resume" })).ok, 15000, 300);
	assert.ok(ok, "после resume вход доведён и publish работает");
});

test("resume после обрыва — relay переподключается сразу, а не после паузы пула", { timeout: 90000 }, async (t) => {
	const port = await freePort();
	const device = spawnDevice();
	let relay = startRelayOn(port);
	t.after(async () => {
		device.kill();
		relay?.stopPump();
		await relay?.bridge.stop();
	});
	await relay.bridge.start();
	await device.call("init", { privKeyHex: PRIV_HEX, relayUrl: `ws://127.0.0.1:${port}` });
	assert.equal((await device.call("tryConnect")).ok, true);
	assert.equal((await device.call("resume")).result, "wake", "вход готов — resume будит relay");

	relay.stopPump();
	await relay.bridge.stop();
	const down = await waitFor(async () => (await device.call("connState")).state !== "connected", 10000);
	assert.ok(down, "обрыв замечен");
	// Держим relay лежащим, пока пауза пула не вырастет (1 → 1.7 → 2.9 → 4.9 → 8.4 с).
	await new Promise((r) => setTimeout(r, 11000));

	relay = startRelayOn(port);
	await relay.bridge.start();
	const t0 = Date.now();
	assert.equal((await device.call("resume", { reason: "online" })).result, "wake");
	const up = await waitFor(async () => (await device.call("connState")).state === "connected", 2500);
	assert.ok(up, `после resume связь за ${Date.now() - t0} мс, без ожидания паузы пула`);
	const probe = await device.call("publishProbe", { text: "после обрыва" });
	assert.equal(probe.ok, true, probe.error);
});
