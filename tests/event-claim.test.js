import { test } from "node:test";
import assert from "node:assert/strict";
import { transportFunctionSource } from "./helpers/transport-source.js";
import { unclaimEvent, releaseEventCursor, resetClaimAttempts, EVENT_CLAIM_MAX_ATTEMPTS } from "../src/ui/signals/event-claim.js";

test("N10: неудача снимает id и удерживает курсор на этом событии", () => {
	const processed = new Set(["e1"]);
	const calls = [];
	const connection = {
		forgetSeen: (subId, eventId) => calls.push(["forget", subId, eventId]),
		holdCursor: (subId, eventId, createdAt) => calls.push(["hold", subId, eventId, createdAt]),
	};
	unclaimEvent(processed, connection, "channel-content", { id: "e1", created_at: 1000 });
	assert.equal(processed.has("e1"), false);
	assert.deepEqual(calls, [
		["forget", "channel-content", "e1"],
		["hold", "channel-content", "e1", 1000],
	]);
});

test("N10: успех отпускает удержание курсора", () => {
	const calls = [];
	const connection = { releaseCursor: (subId, eventId) => calls.push([subId, eventId]) };
	releaseEventCursor(connection, "live-contact-list", "e1");
	assert.deepEqual(calls, [["live-contact-list", "e1"]]);
});

test("R6: восьмая неудача оставляет id занятым и отпускает курсор", () => {
	const id = "e-give-up";
	const processed = new Set();
	const calls = [];
	const connection = {
		forgetSeen: (subId, eventId) => calls.push(["forget", subId, eventId]),
		holdCursor: (subId, eventId, createdAt) => calls.push(["hold", subId, eventId, createdAt]),
		releaseCursor: (subId, eventId) => calls.push(["release", subId, eventId]),
	};
	const event = { id, created_at: 50 };
	for (let i = 0; i < EVENT_CLAIM_MAX_ATTEMPTS - 1; i++) {
		processed.add(id);
		unclaimEvent(processed, connection, "device-announces", event);
		assert.equal(processed.has(id), false);
	}
	processed.add(id);
	unclaimEvent(processed, connection, "device-announces", event);
	assert.equal(processed.has(id), true);
	assert.equal(calls.filter((call) => call[0] === "hold").length, EVENT_CLAIM_MAX_ATTEMPTS - 1);
	assert.deepEqual(calls.at(-1), ["release", "device-announces", id]);
});

test("R6: releaseEventCursor обнуляет счётчик, следующая неудача снова снимает id", () => {
	const id = "e-reset";
	const processed = new Set();
	const connection = {
		forgetSeen() {},
		holdCursor() {},
		releaseCursor() {},
	};
	const event = { id, created_at: 1 };
	for (let i = 0; i < EVENT_CLAIM_MAX_ATTEMPTS - 1; i++) {
		processed.add(id);
		unclaimEvent(processed, connection, "call-signal", event);
	}
	releaseEventCursor(connection, "call-signal", id);
	processed.add(id);
	unclaimEvent(processed, connection, "call-signal", event);
	assert.equal(processed.has(id), false);
});

test("R9: после сброса исчерпанное событие снова получает полный лимит, а не одну попытку", () => {
	const id = "e-new-session";
	const connection = {
		forgetSeen() {},
		holdCursor() {},
		releaseCursor() {},
	};
	const event = { id, created_at: 7 };
	const old = new Set();
	for (let i = 0; i < EVENT_CLAIM_MAX_ATTEMPTS; i++) {
		old.add(id);
		unclaimEvent(old, connection, "device-announces", event);
	}
	assert.equal(old.has(id), true);
	resetClaimAttempts();
	const fresh = new Set([id]);
	unclaimEvent(fresh, connection, "device-announces", event);
	assert.equal(fresh.has(id), false);
});

test("R9: teardown сбрасывает карту попыток", () => {
	assert.match(transportFunctionSource("teardown"), /resetClaimAttempts\(/);
});
