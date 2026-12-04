import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { buildCallSignalEvent } from "../src/domain/calls/signaling-adapter.js";
import { buildSessionPresenceEvent } from "../src/domain/messaging/session-presence.js";
import { getPeerLastSeenAt, notePeerActivity, setRequireSessionPresence } from "../src/domain/messaging/peer-presence.js";
import { classifyRelayReject, noteObservedCreatedAt, noteRelayReject, relayNowSec, resetRelayClock } from "../src/domain/transport/relay-clock.js";
import { eventFromPairedRelay } from "../src/ui/signals/paired-relay.js";

const ALICE_PRIV = new Uint8Array(32).fill(4);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB_PRIV = new Uint8Array(32).fill(5);
const BOB_PUB = bytesToHex(getPublicKey(BOB_PRIV));

before(async () => {
	await db.open();
});

beforeEach(async () => {
	resetRelayClock();
	setRequireSessionPresence(false);
	await db.table("peerPresence").clear();
});

after(() => {
	resetRelayClock();
	setRequireSessionPresence(false);
	db.close();
});

test("часы релея: чужой created_at двигает подпись эфемерных событий", () => {
	const now = Math.floor(Date.now() / 1000);
	assert.equal(noteObservedCreatedAt(now + 90, now), 90);
	assert.equal(relayNowSec(now), now + 90);
	const presence = buildSessionPresenceEvent(ALICE_PRIV);
	const call = buildCallSignalEvent(ALICE_PRIV, BOB_PUB, { type: "offer", sessionId: "s", sdp: "v=0" });
	assert.ok(presence.created_at >= now + 90);
	assert.ok(presence.created_at <= now + 92);
	assert.ok(call.created_at >= now + 90);
	assert.ok(call.created_at <= now + 92);
	assert.equal(noteObservedCreatedAt(now + 10, now), 90);
});

test("отказ релея: протухшее эфемерное — сдвиг, blocked и event too large — сразу", () => {
	assert.equal(classifyRelayReject("invalid: ephemeral event expired"), "clock-behind");
	assert.equal(classifyRelayReject("invalid: created_at too late"), "clock-ahead");
	assert.equal(classifyRelayReject("blocked: pubkey"), "permanent");
	assert.equal(classifyRelayReject("invalid: event too large: 70000"), "permanent");
	assert.equal(classifyRelayReject(""), "retry");
	assert.equal(noteRelayReject("invalid: ephemeral event expired"), "clock-behind");
	assert.equal(relayNowSec(1_700_000_000), 1_700_000_120);
});

test("событие «в сети» только с релея инстанса, текст при сопряжении last seen не двигает", async () => {
	assert.equal(eventFromPairedRelay("wss://relay.isle.example/", "wss://relay.isle.example"), true);
	assert.equal(eventFromPairedRelay("wss://relay.ugolok.tech", "wss://relay.isle.example"), false);
	assert.equal(eventFromPairedRelay("", "wss://relay.isle.example"), false);
	assert.equal(eventFromPairedRelay("wss://relay.ugolok.tech", ""), true);

	setRequireSessionPresence(true);
	await notePeerActivity(ALICE_PUB, BOB_PUB, 2_000, 3_000);
	assert.equal(await getPeerLastSeenAt(ALICE_PUB, BOB_PUB), undefined);
	await notePeerActivity(ALICE_PUB, BOB_PUB, 2_000, 3_000, { session: true });
	assert.equal(await getPeerLastSeenAt(ALICE_PUB, BOB_PUB), 2_000);
});
