// Дыра входа (ревью архитектуры, п. 3): relay не ответил за 8 с при входе — connect() бросал, пул
// продолжал переподключаться сам, а повторный ensureConnected видел «пул есть и подключён» и выходил.
// Издатель и подписки из хвоста connect() так и не создавались: publish() — «нет активного
// соединения» до перезапуска. Здесь: вход при недоступном relay → relay появился → вход доводится.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createFakeRelay } from "./fake-relay.js";
import { createWsBridge } from "./ws-bridge.js";
import { spawnDevice } from "./scenario.js";

const PRIV_HEX = bytesToHex(new Uint8Array(32).fill(41));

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

async function waitFor(fn, timeoutMs, stepMs = 100) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		last = await fn();
		if (last) return last;
		await new Promise((r) => setTimeout(r, stepMs));
	}
	return last;
}

test("вход при недоступном relay: relay появился — повторный вход доводится до конца, publish работает", { timeout: 90000 }, async (t) => {
	const port = await freePort();
	const relayUrl = `ws://127.0.0.1:${port}`;
	const device = spawnDevice();
	let relay = null;
	t.after(async () => {
		device.kill();
		relay?.stopPump();
		await relay?.bridge.stop();
	});

	await device.call("init", { privKeyHex: PRIV_HEX, relayUrl });
	const first = await device.call("tryConnect");
	assert.equal(first.ok, false, "relay молчит — первый вход падает по сроку");

	relay = startRelayOn(port);
	await relay.bridge.start();
	const up = await waitFor(async () => (await device.call("connState")).state === "connected", 40000, 200);
	assert.ok(up, "пул сам переподключился к появившемуся relay");

	const second = await device.call("tryConnect");
	assert.equal(second.ok, true, second.error);
	const probe = await device.call("publishProbe", { text: "после повторного входа" });
	assert.equal(probe.ok, true, `publish после повторного входа: ${probe.error}`);
});

test("вход при недоступном relay: relay появился — вход доводится сам, без нового вызова ensureConnected", { timeout: 90000 }, async (t) => {
	const port = await freePort();
	const relayUrl = `ws://127.0.0.1:${port}`;
	const device = spawnDevice();
	let relay = null;
	t.after(async () => {
		device.kill();
		relay?.stopPump();
		await relay?.bridge.stop();
	});

	await device.call("init", { privKeyHex: PRIV_HEX, relayUrl });
	assert.equal((await device.call("tryConnect")).ok, false);
	relay = startRelayOn(port);
	await relay.bridge.start();
	const probe = await waitFor(async () => {
		const r = await device.call("publishProbe", { text: "сам" });
		return r.ok ? r : null;
	}, 45000, 500);
	assert.ok(probe?.ok, "издатель создан повтором входа без участия экрана");
});
