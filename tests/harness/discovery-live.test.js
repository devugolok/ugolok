import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getPublicKey } from "../../src/core/crypto/keys.js";
import { createFakeRelay } from "./fake-relay.js";
import { createWsBridge } from "./ws-bridge.js";
import { spawnDevice } from "./scenario.js";

const ALICE_PRIV_HEX = bytesToHex(new Uint8Array(32).fill(5));
const BOB_PRIV_HEX = bytesToHex(new Uint8Array(32).fill(6));
const CAROL_PRIV_HEX = bytesToHex(new Uint8Array(32).fill(7));
const ALICE_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(5)));

function pumpAll(relay, promise) {
	const timer = setInterval(() => relay.flushAll(), 5);
	return promise.finally(() => clearInterval(timer));
}

async function waitForCount(device, expected, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	let count = -1;
	while (Date.now() < deadline) {
		count = (await device.call("discoveryCount")).count;
		if (count === expected) return count;
		await new Promise((r) => setTimeout(r, 30));
	}
	return count;
}

function startRelay() {
	let bridge;
	const relay = createFakeRelay({ onDeliver: (connId, msg) => bridge.deliver(connId, msg) });
	bridge = createWsBridge(relay, { port: 0 });
	return { relay, bridge };
}

test("счётчик «Кто здесь» растёт и падает без открытия экрана", { timeout: 30000 }, async (t) => {
	const { relay, bridge } = startRelay();
	const { port } = await bridge.start();
	const relayUrl = `ws://127.0.0.1:${port}`;
	const alice = spawnDevice();
	const bob = spawnDevice();
	t.after(async () => {
		alice.kill();
		bob.kill();
		await bridge.stop();
	});

	await alice.call("init", { privKeyHex: ALICE_PRIV_HEX, relayUrl });
	await bob.call("init", { privKeyHex: BOB_PRIV_HEX, relayUrl });
	await pumpAll(relay, alice.call("connect"));
	await pumpAll(relay, bob.call("connect"));

	const until = Math.floor(Date.now() / 1000) + 3600;
	const pump = setInterval(() => relay.flushAll(), 5);
	try {
		await alice.call("publishDiscovery", { visible: true, visibleUntil: until });
		assert.equal(await waitForCount(bob, 1), 1, "B видит A в счётчике, не открывая «Кто здесь»");
		await alice.call("publishDiscovery", { visible: false });
		assert.equal(await waitForCount(bob, 0), 0, "скрытие A уменьшает счётчик B без экрана");
	} finally {
		clearInterval(pump);
	}

	const timer = await bob.call("discoveryTimerActive");
	assert.equal(timer.active, true, "тик протухания заводится при входе, не при открытии экрана");

	const locked = await bob.call("lockSession");
	assert.equal(locked.active, false, "lock/teardown снимает тик");
});

test("своя карточка не входит в собственный счётчик", { timeout: 30000 }, async (t) => {
	const { relay, bridge } = startRelay();
	const { port } = await bridge.start();
	const relayUrl = `ws://127.0.0.1:${port}`;
	const bob = spawnDevice();
	t.after(async () => {
		bob.kill();
		await bridge.stop();
	});
	await bob.call("init", { privKeyHex: BOB_PRIV_HEX, relayUrl });
	await pumpAll(relay, bob.call("connect"));
	const pump = setInterval(() => relay.flushAll(), 5);
	try {
		await bob.call("publishDiscovery", { visible: true, visibleUntil: Math.floor(Date.now() / 1000) + 3600 });
		await new Promise((r) => setTimeout(r, 300));
		assert.equal((await bob.call("discoveryCount")).count, 0);
	} finally {
		clearInterval(pump);
	}
});

test("уже контакт не входит в счётчик, незнакомец входит", { timeout: 30000 }, async (t) => {
	const { relay, bridge } = startRelay();
	const { port } = await bridge.start();
	const relayUrl = `ws://127.0.0.1:${port}`;
	const alice = spawnDevice();
	const bob = spawnDevice();
	const carol = spawnDevice();
	t.after(async () => {
		alice.kill();
		bob.kill();
		carol.kill();
		await bridge.stop();
	});
	await alice.call("init", { privKeyHex: ALICE_PRIV_HEX, relayUrl });
	await bob.call("init", { privKeyHex: BOB_PRIV_HEX, relayUrl });
	await carol.call("init", { privKeyHex: CAROL_PRIV_HEX, relayUrl });
	await bob.call("becomeContact", { peerPubkey: ALICE_PUB });
	await pumpAll(relay, alice.call("connect"));
	await pumpAll(relay, bob.call("connect"));
	await pumpAll(relay, carol.call("connect"));
	const until = Math.floor(Date.now() / 1000) + 3600;
	const pump = setInterval(() => relay.flushAll(), 5);
	try {
		await alice.call("publishDiscovery", { visible: true, visibleUntil: until });
		await new Promise((r) => setTimeout(r, 400));
		assert.equal((await bob.call("discoveryCount")).count, 0, "контакт A не увеличивает счётчик");
		await carol.call("publishDiscovery", { visible: true, visibleUntil: until });
		assert.equal(await waitForCount(bob, 1), 1, "незнакомец C увеличивает счётчик");
	} finally {
		clearInterval(pump);
	}
});
