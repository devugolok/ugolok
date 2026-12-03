import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { createRelayConnection } from "../src/core/transport/relay-pool.js";
import { runBootstrap, getSyncState, setSyncState } from "../src/core/sync/bootstrap.js";

class FakeWebSocket {
	static instances = [];
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		this.sent = [];
		FakeWebSocket.instances.push(this);
	}
	send(data) {
		this.sent.push(JSON.parse(data));
	}
	close() {
		this.readyState = 3;
		this.onclose?.({});
	}
	_open() {
		this.readyState = 1;
		this.onopen?.({});
	}
	_emit(msg) {
		this.onmessage?.({ data: JSON.stringify(msg) });
	}
}

function setupConnected() {
	FakeWebSocket.instances = [];
	const conn = createRelayConnection("ws://test-relay", { WebSocketImpl: FakeWebSocket });
	conn.connect();
	FakeWebSocket.instances[0]._open();
	return { conn, ws: FakeWebSocket.instances[0] };
}

function ev(id, overrides = {}) {
	return { id, kind: 0, created_at: 1, tags: [], content: "", pubkey: "pk", sig: "sig", ...overrides };
}

function acceptAllVerify(events) {
	return events.map(() => true);
}

const PUBKEY = "a".repeat(64);

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await db.table("events").clear();
	await db.table("messages").clear();
	await db.table("clock").clear();
	await db.table("syncState").clear();
});

after(() => {
	db.close();
});

test("runBootstrap: отправляет ОДИН REQ с двумя фильтрами из TECH.md §12.2 шаг 2", async () => {
	const { conn, ws } = setupConnected();
	const promise = runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot" });
	assert.deepEqual(ws.sent[0], ["REQ", "boot", { authors: [PUBKEY] }, { "#p": [PUBKEY], kinds: [30053] }]);
	ws._emit(["EOSE", "boot"]);
	await promise;
});

test("runBootstrap: события реально попадают в events (mergeEvents), резолвится после EOSE с addedCount", async () => {
	const { conn, ws } = setupConnected();
	const promise = runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot" });
	ws._emit(["EVENT", "boot", ev("e1")]);
	ws._emit(["EVENT", "boot", ev("e2")]);
	ws._emit(["EOSE", "boot"]);

	const result = await promise;
	assert.equal(result.addedCount, 2);
	const stored = await db.table("events").toArray();
	assert.deepEqual(new Set(stored.map((e) => e.id)), new Set(["e1", "e2"]));
});

test("runBootstrap: невалидные (verifyBatch=false) события не попадают в addedCount и не пишутся в events", async () => {
	const { conn, ws } = setupConnected();
	const promise = runBootstrap(conn, PUBKEY, {
		verifyBatch: (events) => events.map((e) => e.id !== "bad"),
		subId: "boot",
	});
	ws._emit(["EVENT", "boot", ev("bad")]);
	ws._emit(["EVENT", "boot", ev("good")]);
	ws._emit(["EOSE", "boot"]);

	const result = await promise;
	assert.equal(result.addedCount, 1);
	const stored = await db.table("events").toArray();
	assert.deepEqual(stored.map((e) => e.id), ["good"]);
});

test("runBootstrap: дубликат (уже в events) не увеличивает addedCount повторно", async () => {
	const { conn, ws } = setupConnected();
	const promise = runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot" });
	ws._emit(["EVENT", "boot", ev("dup")]);
	ws._emit(["EVENT", "boot", ev("dup")]);
	ws._emit(["EOSE", "boot"]);

	const result = await promise;
	assert.equal(result.addedCount, 1);
});

test("runBootstrap: после EOSE lamportValue вычислен и персистирован в clock", async () => {
	await db.table("messages").add({ ownerPubkey: PUBKEY, chatId: "c1", lamportTs: 7, senderPubkey: "pk", id: "m1", status: "sent", deleted: false });
	const { conn, ws } = setupConnected();
	const promise = runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot" });
	ws._emit(["EOSE", "boot"]);

	const result = await promise;
	assert.equal(result.lamportValue, 8);
	const row = await db.table("clock").get([PUBKEY, "lamport"]);
	assert.equal(row.value, 8);
});

test("runBootstrap: записывает syncState.lastSeen для URL соединения", async () => {
	const { conn, ws } = setupConnected();
	const before = Math.floor(Date.now() / 1000);
	const promise = runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot" });
	ws._emit(["EOSE", "boot"]);
	await promise;

	const lastSeen = await getSyncState("ws://test-relay");
	assert.ok(lastSeen >= before);
});

test("runBootstrap: если EOSE не приходит за timeoutMs, резолвится (не висит, не бросает) — событие, пришедшее ДО таймаута и УЖЕ прошедшее свой batch-window (subscriber.js, 200мс), всё равно учтено", async () => {
	const { conn, ws } = setupConnected();
	// timeoutMs > DEFAULT_BATCH_WINDOW_MS (200мс) — иначе таймаут сработает
	// раньше, чем subscriber успеет сделать flush() пришедшего батча.
	const promise = runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot", timeoutMs: 300 });
	ws._emit(["EVENT", "boot", ev("e1")]);
	// EOSE сознательно не эмитируется — таймаут должен сработать сам.

	const result = await promise;
	assert.equal(result.addedCount, 1);
	assert.ok(typeof result.lamportValue === "number");
});

test("runBootstrap: EOSE, пришедший ПОСЛЕ таймаута, не бросает и не пересчитывает уже вернувшийся результат", async () => {
	const { conn, ws } = setupConnected();
	const result = await runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot", timeoutMs: 20 });
	assert.equal(result.addedCount, 0);
	// handler снят в finally — этот EOSE должен просто не иметь эффекта, не падать.
	ws._emit(["EOSE", "boot"]);
	ws._emit(["EVENT", "boot", ev("late")]);
});

test("P15: таймаут EOSE не ставит курсор ни на сейчас, ни на самое свежее из уже пришедших", async () => {
	await setSyncState("ws://test-relay", 50);
	const { conn, ws } = setupConnected();
	const promise = runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot", timeoutMs: 300 });
	ws._emit(["EVENT", "boot", ev("old", { created_at: 40 })]);
	ws._emit(["EVENT", "boot", ev("new", { created_at: 80 })]);
	await promise;
	assert.equal(await getSyncState("ws://test-relay"), 50);
});

test("R2: таймаут EOSE не двигает курсор, даже если уже пришло более новое событие", async () => {
	await setSyncState("ws://test-relay", 50);
	const { conn, ws } = setupConnected();
	const promise = runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot", timeoutMs: 300 });
	ws._emit(["EVENT", "boot", ev("newest-first", { created_at: 80 })]);
	ws._emit(["EVENT", "boot", ev("older", { created_at: 40 })]);
	await promise;
	assert.equal(await getSyncState("ws://test-relay"), 50);
	const stored = await db.table("events").toArray();
	assert.deepEqual(stored.map((e) => e.id).sort(), ["newest-first", "older"]);
});

test("P15: таймаут без событий оставляет прежний курсор", async () => {
	await setSyncState("ws://test-relay", 50);
	const { conn } = setupConnected();
	await runBootstrap(conn, PUBKEY, { verifyBatch: acceptAllVerify, subId: "boot", timeoutMs: 20 });
	assert.equal(await getSyncState("ws://test-relay"), 50);
});

test("getSyncState/setSyncState: базовый round-trip", async () => {
	assert.equal(await getSyncState("ws://unknown"), undefined);
	await setSyncState("ws://r1", 12345);
	assert.equal(await getSyncState("ws://r1"), 12345);
});
