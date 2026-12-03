import { test } from "node:test";
import assert from "node:assert/strict";

function makeStorage() {
	const map = new Map();
	return {
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => map.set(k, String(v)),
		removeItem: (k) => map.delete(k),
		clear: () => map.clear(),
	};
}

globalThis.sessionStorage = makeStorage();
globalThis.localStorage = makeStorage();

const { record, getDeliveryTraceRows, setDeliveryTraceEnabled, resetDeliveryTraceForTests, clipIdentityFields } = await import(
	"../src/core/diag/delivery-trace.js"
);

const FULL = "a".repeat(64);

test.beforeEach(() => {
	resetDeliveryTraceForTests();
	setDeliveryTraceEnabled(false);
});

test.after(() => {
	resetDeliveryTraceForTests();
	setDeliveryTraceEnabled(false);
});

test("N11: поле contact в журнале доставки усекается, секрет не пишется", () => {
	setDeliveryTraceEnabled(true);
	record("recv.welcome", { contact: FULL, text: "привет", dbKey: "secret" });
	const detail = getDeliveryTraceRows()[0].detail;
	assert.equal(detail.contact, "aaaaaaaaaa…");
	assert.equal(detail.text, undefined);
	assert.equal(detail.dbKey, undefined);
});

test("N11: снимок диагностики усекает pubkey владельца и собеседника", () => {
	const clipped = clipIdentityFields({
		ownerPubkey: FULL,
		messages: [{ senderPubkey: FULL, chatId: "b".repeat(64), text: "нет" }],
		exportedAt: "2026-10-20",
	});
	assert.equal(clipped.ownerPubkey, "aaaaaaaaaa…");
	assert.equal(clipped.messages[0].senderPubkey, "aaaaaaaaaa…");
	assert.equal(clipped.messages[0].chatId, "bbbbbbbbbb…");
	assert.equal(clipped.messages[0].text, "нет");
	assert.equal(clipped.exportedAt, "2026-10-20");
});
