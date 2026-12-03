// Смена relay (reconnectWithNewSettings): teardown закрывает старый пул, но событие close его
// сокета приходит асинхронно. Если оно приходит ПОСЛЕ подключения нового пула (на CI так и
// было — характеризационный тест «смена relay» упал), обработчик состояния старого пула писал
// connState = "disconnected" и отклонял висящие publish НОВОГО издателя (publisher?.rejectAll).
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createFakeRelay } from "./fake-relay.js";
import { createWsBridge } from "./ws-bridge.js";
import { spawnDevice } from "./scenario.js";

const PRIV_HEX = bytesToHex(new Uint8Array(32).fill(61));

async function startRelay(t) {
	let bridge;
	const relay = createFakeRelay({ onDeliver: (connId, msg) => bridge.deliver(connId, msg) });
	bridge = createWsBridge(relay, { port: 0 });
	const { port } = await bridge.start();
	const pump = setInterval(() => relay.flushAll(), 5);
	t.after(async () => {
		clearInterval(pump);
		bridge.thaw();
		await bridge.stop();
	});
	return { relay, bridge, url: `ws://127.0.0.1:${port}` };
}

test("смена relay: позднее закрытие старого пула не сбивает состояние и отправку нового", { timeout: 60000 }, async (t) => {
	const first = await startRelay(t);
	const second = await startRelay(t);
	const device = spawnDevice();
	t.after(() => device.kill());
	await device.call("init", { privKeyHex: PRIV_HEX, relayUrl: first.url });
	assert.equal((await device.call("tryConnect")).ok, true);

	first.bridge.freeze();
	const switched = await device.call("switchRelay", { relayUrl: second.url });
	assert.equal(switched.ok, true, switched.error);
	assert.equal((await device.call("connState")).state, "connected");

	first.bridge.thaw();
	await new Promise((r) => setTimeout(r, 500));
	assert.equal((await device.call("connState")).state, "connected", "старый пул закрылся позже — состояние нового не меняется");
	const probe = await device.call("publishProbe", { text: "после позднего закрытия" });
	assert.equal(probe.ok, true, probe.error);
});
