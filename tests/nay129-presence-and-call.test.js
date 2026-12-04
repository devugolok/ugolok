import { test } from "node:test";
import assert from "node:assert/strict";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { verify } from "../src/core/crypto/sign.js";
import { buildSessionPresenceEvent, isPresenceFresh, PRESENCE_FRESH_MS, SESSION_PRESENCE_KIND } from "../src/domain/messaging/session-presence.js";
import { callEndStaysVisible } from "../src/domain/calls/call-fsm.js";
import { relayStateForBanner } from "../src/ui/relay-banner-state.js";
import { NEVER_MIRROR_KINDS } from "../server/strfry/write-policy.mjs";

const PRIV = new Uint8Array(32).fill(7);

test("присутствие: kind 20078, пустые теги, подпись, окно свежести 90 с", () => {
	const now = 1_700_000_000;
	const event = buildSessionPresenceEvent(PRIV, now);
	assert.equal(event.kind, SESSION_PRESENCE_KIND);
	assert.equal(event.pubkey, bytesToHex(getPublicKey(PRIV)));
	assert.deepEqual(event.tags, []);
	assert.equal(event.content, "");
	assert.equal(verify(event), true);
	assert.equal(isPresenceFresh(now, now), true);
	assert.equal(isPresenceFresh(now, now + PRESENCE_FRESH_MS / 1000 - 1), true);
	assert.equal(isPresenceFresh(now, now + PRESENCE_FRESH_MS / 1000), false);
	assert.equal(isPresenceFresh(now, now - 1), false);
	assert.equal(isPresenceFresh(null, now), false);
	assert.equal(NEVER_MIRROR_KINDS.has(SESSION_PRESENCE_KIND), true);
});

test("callEndStaysVisible: три причины ошибки остаются, отмена звонка — нет", () => {
	assert.equal(callEndStaysVisible("no_answer"), true);
	assert.equal(callEndStaysVisible("connect_failed"), true);
	assert.equal(callEndStaysVisible("signal_failed"), true);
	assert.equal(callEndStaysVisible("cancelled"), false);
	assert.equal(callEndStaysVisible("hangup"), false);
	assert.equal(callEndStaysVisible("mic_unavailable"), false);
});

test("баннер: сопряжённый член важнее агрегата пула", () => {
	const members = [
		{ url: "wss://official.example", state: "subscribed" },
		{ url: "wss://isle.example/", state: "disconnected" },
	];
	assert.equal(relayStateForBanner("subscribed", members, "wss://isle.example"), "disconnected");
	assert.equal(relayStateForBanner("subscribed", members, ""), "subscribed");
	assert.equal(relayStateForBanner("connected", members, "wss://missing.example"), "disconnected");
	members[1].state = "subscribed";
	assert.equal(relayStateForBanner("subscribed", members, "wss://isle.example"), "subscribed");
});
