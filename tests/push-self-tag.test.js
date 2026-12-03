import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveSelfKey, selfTagValue, groupEventTemplate, SELF_TAG_NAME } from "../src/domain/push/self-tag.js";

// Общий тест-вектор с agent/internal/pushbridge/webhook_test.go (SelfTagValue).
test("selfTagValue: тест-вектор совпадает с мостом", () => {
	const S = new Uint8Array(32).fill(7);
	assert.equal(selfTagValue(S, 445, "ab", 1700000000), "caad648a1a0e0a189635b2e0e1980de5");
});

test("deriveSelfKey: 32 байта, детерминирован, принимает hex и байты", () => {
	const priv = new Uint8Array(32).fill(1);
	const a = deriveSelfKey(priv);
	const b = deriveSelfKey("01".repeat(32));
	assert.equal(a.length, 32);
	assert.deepEqual(a, b);
	assert.notDeepEqual(a, deriveSelfKey(new Uint8Array(32).fill(2)));
});

test("groupEventTemplate: h + un, значение зависит от created_at и группы", () => {
	const priv = new Uint8Array(32).fill(1);
	const ev = groupEventTemplate(priv, "aa", "x", 100);
	assert.equal(ev.kind, 445);
	assert.equal(ev.created_at, 100);
	assert.deepEqual(ev.tags[0], ["h", "aa"]);
	assert.equal(ev.tags[1][0], SELF_TAG_NAME);
	assert.equal(ev.tags[1][1], selfTagValue(deriveSelfKey(priv), 445, "aa", 100));
	assert.match(ev.tags[1][1], /^[0-9a-f]{32}$/);
	assert.notEqual(groupEventTemplate(priv, "aa", "x", 101).tags[1][1], ev.tags[1][1]);
	assert.notEqual(groupEventTemplate(priv, "bb", "x", 100).tags[1][1], ev.tags[1][1]);
});

test("groupEventTemplate: без ключа — только h", () => {
	assert.deepEqual(groupEventTemplate(null, "aa", "x", 1).tags, [["h", "aa"]]);
});
