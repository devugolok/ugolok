// NAY-100. Живой транспорт: после удаления чата коммиттер публикует новый пакет
// ключей, собеседник со старой группой пишет в неё, затем коммиттер начинает
// разговор заново. Первое сообщение новой группы обязано дойти, даже если
// kind 445 обгоняет Welcome.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getPublicKey } from "../../src/core/crypto/keys.js";
import { createFakeRelay } from "./fake-relay.js";
import { createWsBridge } from "./ws-bridge.js";
import { spawnDevice } from "./scenario.js";

const ALICE_PRIV_HEX = bytesToHex(new Uint8Array(32).fill(5));
const BOB_PRIV_HEX = bytesToHex(new Uint8Array(32).fill(6));
const ALICE_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(5)));
const BOB_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(6)));

function pumpAll(relay, promise) {
	const timer = setInterval(() => relay.flushAll(), 5);
	return promise.finally(() => clearInterval(timer));
}

async function waitTexts(relay, device, contactPubkey, includes, timeoutMs = 8000) {
	const deadline = Date.now() + timeoutMs;
	let debug = null;
	while (Date.now() < deadline) {
		relay.flushAll();
		debug = await device.call("chatDebug", { contactPubkey });
		if (includes.every((text) => debug.texts.includes(text))) return debug;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return debug;
}

test("первое сообщение нового разговора доходит собеседнику со старой группой", { timeout: 30000 }, async (t) => {
	let bridge;
	const relay = createFakeRelay({ onDeliver: (connId, msg) => bridge.deliver(connId, msg) });
	bridge = createWsBridge(relay, { port: 0 });
	const { port } = await bridge.start();
	const relayUrl = `ws://127.0.0.1:${port}`;
	const alice = spawnDevice();
	const bob = spawnDevice();
	t.after(async () => {
		alice.kill();
		bob.kill();
		await bridge.stop();
	});

	await pumpAll(relay, alice.call("init", { privKeyHex: ALICE_PRIV_HEX, relayUrl }));
	await pumpAll(relay, bob.call("init", { privKeyHex: BOB_PRIV_HEX, relayUrl }));
	await alice.call("becomeContact", { peerPubkey: BOB_PUB });
	await bob.call("becomeContact", { peerPubkey: ALICE_PUB });
	await pumpAll(relay, alice.call("connect"));
	await pumpAll(relay, bob.call("connect"));

	await pumpAll(relay, alice.call("send", { contactPubkey: BOB_PUB, text: "hello" }));
	const hello = await waitTexts(relay, bob, ALICE_PUB, ["hello"]);
	assert.ok(hello.texts.includes("hello"), `привет не дошёл: ${JSON.stringify(hello)}`);

	await pumpAll(relay, alice.call("deleteChat", { contactPubkey: BOB_PUB }));
	await pumpAll(relay, alice.call("republishKeyPackage"));
	await new Promise((resolve) => setTimeout(resolve, 300));
	await pumpAll(relay, bob.call("send", { contactPubkey: ALICE_PUB, text: "old" }));
	await new Promise((resolve) => setTimeout(resolve, 500));
	const aliceAfterOld = await alice.call("chatDebug", { contactPubkey: BOB_PUB });
	assert.equal(aliceAfterOld.texts.includes("old"), false, `старый чат вернулся: ${JSON.stringify(aliceAfterOld)}`);

	await pumpAll(relay, alice.call("send", { contactPubkey: BOB_PUB, text: "fresh" }));
	const fresh = await waitTexts(relay, bob, ALICE_PUB, ["fresh"], 8000);
	const aliceFresh = await alice.call("chatDebug", { contactPubkey: BOB_PUB });
	assert.ok(aliceFresh.texts.includes("fresh"), `у отправителя нет fresh: ${JSON.stringify(aliceFresh)}`);
	assert.equal(aliceFresh.texts.includes("hello") || aliceFresh.texts.includes("old"), false, `удалённое вернулось: ${JSON.stringify(aliceFresh)}`);
	assert.ok(fresh.texts.includes("fresh"), `Боб не увидел первое сообщение нового разговора: ${JSON.stringify(fresh)}`);
	assert.equal(fresh.texts.includes("hello"), true, `старая история Боба пропала: ${JSON.stringify(fresh)}`);

	await pumpAll(relay, bob.call("send", { contactPubkey: ALICE_PUB, text: "reply" }));
	const reply = await waitTexts(relay, alice, BOB_PUB, ["reply"], 8000);
	assert.ok(reply.texts.includes("reply"), `ответ не дошёл удалившему: ${JSON.stringify(reply)}`);
	assert.equal(reply.texts.includes("old"), false, `ответ воскресил старое: ${JSON.stringify(reply)}`);
});
