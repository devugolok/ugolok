import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDiscoveryEvent, planDiscoverySnapshot, isCompleteDiscoverySnapshot, DISCOVERY_SNAPSHOT_COMPLETE_MAX } from "../src/domain/discovery/discovery.js";

const NOW = Math.floor(Date.now() / 1000);
const A = new Uint8Array(32).fill(11);
const B = new Uint8Array(32).fill(12);
const visible = (priv, at = NOW) => buildDiscoveryEvent(priv, { visible: true, channels: [], visibleUntil: at + 3600, bio: "x" }, at);
const hidden = (priv, at = NOW) => buildDiscoveryEvent(priv, { visible: false, channels: [], visibleUntil: 0 }, at);
const row = (pubkey, updatedAt = NOW - 100) => ({ pubkey, visible: true, visibleUntil: NOW + 999, updatedAt });

test("полный снимок: карточка, которой больше нет на реле, удаляется из кэша", () => {
	const a = visible(A);
	const plan = planDiscoverySnapshot([row(a.pubkey), row("d".repeat(64))], [a], { complete: true });
	assert.deepEqual(plan.puts.map((r) => r.pubkey), [a.pubkey]);
	assert.deepEqual(plan.deletes, ["d".repeat(64)]);
});

test("неполный снимок (несколько read-реле): отсутствие в снимке ничего не удаляет (регрессия T3)", () => {
	const a = visible(A);
	const plan = planDiscoverySnapshot([row(a.pubkey), row("d".repeat(64))], [a], { complete: false });
	assert.deepEqual(plan.deletes, []);
	const empty = planDiscoverySnapshot([row("d".repeat(64))], [], {});
	assert.deepEqual(empty, { puts: [], deletes: [] });
});

test("скрывающее событие заменяет карточку (visible:false), старое событие не откатывает кэш", () => {
	const h = hidden(A);
	const plan = planDiscoverySnapshot([row(h.pubkey)], [h]);
	assert.equal(plan.puts.length, 1);
	assert.equal(plan.puts[0].visible, false);
	const old = visible(A, NOW - 1000);
	assert.deepEqual(planDiscoverySnapshot([row(old.pubkey, NOW)], [old]), { puts: [], deletes: [] });
});

test("невалидное новое событие (срок дальше суток) убирает прежнюю карточку автора", () => {
	const b = buildDiscoveryEvent(B, { visible: true, channels: [], visibleUntil: NOW + 30 * 86400 }, NOW);
	const plan = planDiscoverySnapshot([row(b.pubkey)], [b]);
	assert.deepEqual(plan.puts, []);
	assert.deepEqual(plan.deletes, [b.pubkey]);
	// без кэша — просто пропустить
	assert.deepEqual(planDiscoverySnapshot([], [b]), { puts: [], deletes: [] });
});

test("из нескольких событий автора берётся самое новое", () => {
	const older = visible(A, NOW - 10);
	const newer = hidden(A, NOW);
	const plan = planDiscoverySnapshot([], [newer, older]);
	assert.equal(plan.puts.length, 1);
	assert.equal(plan.puts[0].visible, false);
});

test("isCompleteDiscoverySnapshot: одно read-реле — да, два — нет, у предела выдачи — нет", () => {
	const one = { getMembers: () => [{ url: "wss://a", read: true }, { url: "wss://w", read: false }] };
	const two = { getMembers: () => [{ url: "wss://a", read: true }, { url: "wss://b", read: true }] };
	assert.equal(isCompleteDiscoverySnapshot(one, []), true);
	assert.equal(isCompleteDiscoverySnapshot(two, []), false);
	assert.equal(isCompleteDiscoverySnapshot({}, []), true);
	assert.equal(isCompleteDiscoverySnapshot(one, new Array(DISCOVERY_SNAPSHOT_COMPLETE_MAX).fill({})), false);
	assert.equal(isCompleteDiscoverySnapshot(one, null), false);
});
