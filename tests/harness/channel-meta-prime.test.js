import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getPublicKey } from "../../src/core/crypto/keys.js";
import { createFakeRelay } from "./fake-relay.js";
import { createWsBridge } from "./ws-bridge.js";
import { spawnDevice } from "./scenario.js";

// Живой тест 2026-10-21: новый канал ~25с висел в «Доступных» как «(без названия)».
// После гранта клиент шлёт разовый узкий REQ на метаданные нового топика
// (до общей переподписки "channel-content") и закрывает его по EOSE.

const ALICE_PRIV_HEX = bytesToHex(new Uint8Array(32).fill(7));
const BOB_PRIV_HEX = bytesToHex(new Uint8Array(32).fill(8));
const ALICE_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(7)));
const BOB_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(8)));

test("новый канал: название приходит разовым REQ сразу после гранта", { timeout: 40000 }, async (t) => {
	let bridge;
	const relay = createFakeRelay({ onDeliver: (connId, msg) => bridge.deliver(connId, msg) });
	const reqs = [];
	const closed = [];
	const origSub = relay.subscribe;
	const origUnsub = relay.unsubscribe;
	relay.subscribe = (connId, subId, filters) => {
		reqs.push({ subId, filters });
		return origSub(connId, subId, filters);
	};
	relay.unsubscribe = (connId, subId) => {
		closed.push(subId);
		return origUnsub(connId, subId);
	};
	bridge = createWsBridge(relay, { port: 0 });
	const { port } = await bridge.start();
	const relayUrl = `ws://127.0.0.1:${port}`;
	const alice = spawnDevice();
	const bob = spawnDevice();
	const pump = setInterval(() => relay.flushAll(), 5);
	t.after(async () => {
		clearInterval(pump);
		alice.kill();
		bob.kill();
		await bridge.stop();
	});
	await alice.call("init", { privKeyHex: ALICE_PRIV_HEX, relayUrl });
	await bob.call("init", { privKeyHex: BOB_PRIV_HEX, relayUrl });
	await alice.call("becomeContact", { peerPubkey: BOB_PUB });
	await bob.call("becomeContact", { peerPubkey: ALICE_PUB });
	await alice.call("connect");
	await bob.call("connect");

	await alice.call("createChannelForMember", { name: "Канал", memberPubkey: BOB_PUB });
	const deadline = Date.now() + 10000;
	let lists;
	while (Date.now() < deadline) {
		lists = await bob.call("channelLists");
		if (lists.available.some((c) => c.name === "Канал")) break;
		await new Promise((r) => setTimeout(r, 100));
	}
	assert.ok(lists.available.some((c) => c.name === "Канал"), "Bob видит канал с названием: " + JSON.stringify(lists));

	const prime = reqs.find((r) => r.subId.startsWith("channel-meta-prime-"));
	assert.ok(prime, "разовый REQ метаданных нового канала: " + JSON.stringify(reqs.map((r) => r.subId)));
	assert.deepEqual(prime.filters[0].kinds, [30060, 30054]);
	assert.equal(prime.filters[0]["#h"].length, 1);
	const primeIdx = reqs.indexOf(prime);
	const contentAfter = reqs.findIndex((r, i) => i > primeIdx && r.subId === "channel-content");
	assert.ok(contentAfter > primeIdx, "общая переподписка — после разового REQ");

	const closeDeadline = Date.now() + 3000;
	while (!closed.includes(prime.subId) && Date.now() < closeDeadline) await new Promise((r) => setTimeout(r, 50));
	assert.ok(closed.includes(prime.subId), "разовый REQ закрыт по EOSE");
});
