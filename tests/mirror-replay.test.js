import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sign } from "../src/core/crypto/sign.js";
import { deriveMasterSecret, deriveMirrorKey } from "../src/core/crypto/derivation.js";
import { buildMirrorEvent } from "../src/domain/messaging/mirror.js";
import { ingestMirroredEvent } from "../src/ui/signals/transport/routes/mirror.js";
import { processedEventIds } from "../src/ui/signals/transport/event-gate.js";

const PRIV = new Uint8Array(32).fill(9);
const OWNER = bytesToHex(getPublicKey(PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const MIRROR_KEY = deriveMirrorKey(deriveMasterSecret(PRIV));

before(async () => {
	await db.open();
});
beforeEach(async () => {
	processedEventIds.clear();
	await db.table("messages").clear();
	await db.table("clock").clear();
	await db.table("chatTombstones").clear();
});
after(() => db.close());

test("NAY-87: повтор зеркала не тикает часы Лампорта, даже после сброса виденных id", async () => {
	const payload = {
		contactPubkey: "c".repeat(64),
		lamportTs: 5,
		senderPubkey: OWNER,
		text: "своё",
		msgId: "m-replay",
	};
	const event = sign(buildMirrorEvent(payload, MIRROR_KEY, "ab".repeat(16), 1_700_000_000), PRIV);
	assert.equal(await ingestMirroredEvent(OWNER, MIRROR_KEY, DB_KEY, event), true);
	const afterFirst = (await db.table("clock").get([OWNER, "lamport"])).value;
	assert.ok(afterFirst > payload.lamportTs);
	assert.equal(await ingestMirroredEvent(OWNER, MIRROR_KEY, DB_KEY, event), false);
	processedEventIds.delete(event.id);
	assert.equal(await ingestMirroredEvent(OWNER, MIRROR_KEY, DB_KEY, event), false);
	assert.equal((await db.table("clock").get([OWNER, "lamport"])).value, afterFirst);
	assert.equal(await db.table("messages").count(), 1);
});
