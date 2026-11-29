// Характеризационные тесты перед разбиением transport.js (transport-decomposition.md, шаг 0):
// фиксируют ТЕКУЩЕЕ поведение настоящего transport.js в отдельном процессе (fake-indexeddb +
// fake-relay по WebSocket). Остальные сценарии плана уже покрыты рядом:
//   отправка/приём в чате — chat-open-request.test.js; заявка в контакты (конверт) —
//   contacts-live.test.js; пост в канале — channel-subscribe.test.js; «Кто здесь» —
//   discovery-live.test.js; обрыв и восстановление — transport-resume.test.js, login-retry.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getPublicKey } from "../../src/core/crypto/keys.js";
import { createFakeRelay } from "./fake-relay.js";
import { createWsBridge } from "./ws-bridge.js";
import { spawnDevice } from "./scenario.js";

const A_PRIV = new Uint8Array(32).fill(51);
const B_PRIV = new Uint8Array(32).fill(52);
const A_PRIV_HEX = bytesToHex(A_PRIV);
const B_PRIV_HEX = bytesToHex(B_PRIV);
const A_PUB = bytesToHex(getPublicKey(A_PRIV));
const B_PUB = bytesToHex(getPublicKey(B_PRIV));

async function startRelay(t) {
	let bridge;
	const relay = createFakeRelay({ onDeliver: (connId, msg) => bridge.deliver(connId, msg) });
	bridge = createWsBridge(relay, { port: 0 });
	const { port } = await bridge.start();
	const pump = setInterval(() => relay.flushAll(), 5);
	t.after(async () => {
		clearInterval(pump);
		await bridge.stop();
	});
	return { relay, url: `ws://127.0.0.1:${port}` };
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

test("характеризация: вход → выход (lock) → publish отказывает → повторный вход → publish работает", { timeout: 60000 }, async (t) => {
	const { url } = await startRelay(t);
	const device = spawnDevice();
	t.after(() => device.kill());
	await device.call("init", { privKeyHex: A_PRIV_HEX, relayUrl: url });
	assert.equal((await device.call("tryConnect")).ok, true);
	assert.equal((await device.call("connState")).state, "connected");
	assert.equal((await device.call("publishProbe", { text: "до выхода" })).ok, true);

	await device.call("lockSession");
	assert.notEqual((await device.call("connState")).state, "connected", "после выхода соединения нет");
	const afterLock = await device.call("publishProbe", { text: "после выхода" });
	assert.equal(afterLock.ok, false, "после выхода publish не уходит");
	assert.equal((await device.call("resume")).result, "idle", "после выхода resume ничего не делает");

	assert.equal((await device.call("tryConnect")).ok, true);
	assert.equal((await device.call("publishProbe", { text: "после повторного входа" })).ok, true);
});

test("характеризация: смена relay — пул переезжает, публикация уходит на новый relay", { timeout: 60000 }, async (t) => {
	const first = await startRelay(t);
	const second = await startRelay(t);
	const device = spawnDevice();
	t.after(() => device.kill());
	await device.call("init", { privKeyHex: A_PRIV_HEX, relayUrl: first.url });
	assert.equal((await device.call("tryConnect")).ok, true);

	const switched = await device.call("switchRelay", { relayUrl: second.url });
	assert.equal(switched.ok, true, switched.error);
	assert.equal((await device.call("connState")).state, "connected");
	const probe = await device.call("publishProbe", { text: "на новый relay" });
	assert.equal(probe.ok, true, probe.error);
	const onSecond = second.relay.stored().some((e) => e.kind === 1 && e.content === "на новый relay");
	const onFirst = first.relay.stored().some((e) => e.kind === 1 && e.content === "на новый relay");
	assert.equal(onSecond, true, "событие на новом relay");
	assert.equal(onFirst, false, "старый relay больше не получает публикаций");
});

test("характеризация: общая папка — грант доходит до получателя, появляется доля", { timeout: 60000 }, async (t) => {
	const { url } = await startRelay(t);
	const alice = spawnDevice();
	const bob = spawnDevice();
	t.after(() => {
		alice.kill();
		bob.kill();
	});
	await alice.call("init", { privKeyHex: A_PRIV_HEX, relayUrl: url });
	await bob.call("init", { privKeyHex: B_PRIV_HEX, relayUrl: url });
	await alice.call("becomeContact", { peerPubkey: B_PUB });
	await bob.call("becomeContact", { peerPubkey: A_PUB });
	assert.equal((await alice.call("tryConnect")).ok, true);
	assert.equal((await bob.call("tryConnect")).ok, true);
	assert.deepEqual((await bob.call("mountRoots")).rootIds, []);

	const shared = await alice.call("shareNewFolder", { peerPubkey: B_PUB, name: "Общая" });
	assert.equal(shared.ok, true, shared.error);
	const roots = await waitFor(async () => {
		const r = (await bob.call("mountRoots")).rootIds;
		return r.length > 0 ? r : null;
	}, 10000);
	assert.ok(roots, "у получателя появилась доля без повторного входа");
	assert.equal(roots.length, 1);
});
