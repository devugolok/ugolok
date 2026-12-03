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

function startRelay() {
	let bridge;
	const relay = createFakeRelay({ onDeliver: (connId, msg) => bridge.deliver(connId, msg) });
	bridge = createWsBridge(relay, { port: 0 });
	return { relay, bridge };
}

async function waitFor(device, pred, timeoutMs = 8000) {
	const deadline = Date.now() + timeoutMs;
	let snap = null;
	while (Date.now() < deadline) {
		snap = await device.call("contactSnapshot");
		if (pred(snap)) return snap;
		await new Promise((r) => setTimeout(r, 30));
	}
	return snap;
}

async function onlinePair(t) {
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
	return { relay, alice, bob };
}

test("заявка и принятие видны собеседнику без повторного входа", { timeout: 30000 }, async (t) => {
	const { relay, alice, bob } = await onlinePair(t);
	const pump = setInterval(() => relay.flushAll(), 5);
	try {
		await alice.call("sendContactRequest", { peerPubkey: BOB_PUB, greeting: "привет" });
		const incoming = await waitFor(bob, (s) => s.incoming.includes(ALICE_PUB));
		assert.ok(incoming.incoming.includes(ALICE_PUB), "B видит заявку в incomingRequests, не перелогиниваясь");

		await bob.call("acceptContactRequest", { peerPubkey: ALICE_PUB });
		const aliceContacts = await waitFor(alice, (s) => s.contacts.includes(BOB_PUB));
		const bobContacts = await waitFor(bob, (s) => s.contacts.includes(ALICE_PUB));
		assert.ok(aliceContacts.contacts.includes(BOB_PUB), "A видит контакт без повторного входа");
		assert.ok(bobContacts.contacts.includes(ALICE_PUB));
		assert.equal(aliceContacts.incoming.includes(BOB_PUB), false);
		assert.equal(bobContacts.incoming.includes(ALICE_PUB), false);
	} finally {
		clearInterval(pump);
	}
});

test("встречные заявки делают обоих контактами", { timeout: 30000 }, async (t) => {
	const { relay, alice, bob } = await onlinePair(t);
	const pump = setInterval(() => relay.flushAll(), 5);
	try {
		await Promise.all([
			alice.call("sendContactRequest", { peerPubkey: BOB_PUB }),
			bob.call("sendContactRequest", { peerPubkey: ALICE_PUB }),
		]);
		const a = await waitFor(alice, (s) => s.contacts.includes(BOB_PUB));
		const b = await waitFor(bob, (s) => s.contacts.includes(ALICE_PUB));
		assert.ok(a.contacts.includes(BOB_PUB));
		assert.ok(b.contacts.includes(ALICE_PUB));
	} finally {
		clearInterval(pump);
	}
});

test("удаление видно сразу, повторный вход не воскрешает заявку, старый 3014 не снимает новую дружбу", { timeout: 40000 }, async (t) => {
	const { relay, alice, bob } = await onlinePair(t);
	const pump = setInterval(() => relay.flushAll(), 5);
	try {
		await alice.call("sendContactRequest", { peerPubkey: BOB_PUB });
		await waitFor(bob, (s) => s.incoming.includes(ALICE_PUB));
		await bob.call("acceptContactRequest", { peerPubkey: ALICE_PUB });
		await waitFor(alice, (s) => s.contacts.includes(BOB_PUB));
		await waitFor(bob, (s) => s.contacts.includes(ALICE_PUB));

		await alice.call("removeContact", { peerPubkey: BOB_PUB });
		const aliceGone = await waitFor(alice, (s) => !s.contacts.includes(BOB_PUB));
		const bobGone = await waitFor(bob, (s) => !s.contacts.includes(ALICE_PUB));
		assert.equal(aliceGone.contacts.includes(BOB_PUB), false);
		assert.equal(bobGone.contacts.includes(ALICE_PUB), false, "B теряет A без повторного входа и без паузы на следующую секунду");

		await bob.call("lockSession");
		await pumpAll(relay, bob.call("connect"));
		const revivalDeadline = Date.now() + 1000;
		while (Date.now() < revivalDeadline) {
			const revived = await bob.call("contactSnapshot");
			assert.equal(revived.incoming.includes(ALICE_PUB), false, "старый 3001 после удаления не создаёт входящую");
			assert.equal(revived.contacts.includes(ALICE_PUB), false, "повторный вход не возвращает контакт");
			await new Promise((r) => setTimeout(r, 50));
		}

		await alice.call("sendContactRequest", { peerPubkey: BOB_PUB, greeting: "ещё раз" });
		const again = await waitFor(bob, (s) => s.incoming.includes(ALICE_PUB));
		assert.ok(again.incoming.includes(ALICE_PUB), "новая заявка в ту же секунду, что и удаление, доходит");
		await bob.call("acceptContactRequest", { peerPubkey: ALICE_PUB });
		await waitFor(bob, (s) => s.contacts.includes(ALICE_PUB));
		await waitFor(alice, (s) => s.contacts.includes(BOB_PUB));

		await bob.call("lockSession");
		await pumpAll(relay, bob.call("connect"));
		await new Promise((r) => setTimeout(r, 1000));
		const kept = await bob.call("contactSnapshot");
		assert.ok(kept.contacts.includes(ALICE_PUB), "полный повтор 1059, включая старый 3014, не снимает более новую дружбу");
		assert.equal(kept.incoming.includes(ALICE_PUB), false);
	} finally {
		clearInterval(pump);
	}
});
