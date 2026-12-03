// Запасные адреса relay на уровне сокета: имя relay (url) не меняется, меняется только то,
// на что открывается WebSocket. Сеть и таймеры — поддельные.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRelayConnection, createRelayPool, publishToRelay } from "../src/core/transport/relay-pool.js";
import { createEndpointRegistry } from "../src/core/transport/endpoint-candidates.js";

const P = "wss://relay.ugolok.tech";
const B1 = "wss://relay.ugolok.tech:8443";
const B2 = "wss://backup.example.org/relay";

class FakeWS {
	static instances = [];
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		this.sent = [];
		FakeWS.instances.push(this);
	}
	send(d) {
		this.sent.push(d);
	}
	close() {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.onclose?.({ code: 1005 });
	}
	_open() {
		this.readyState = 1;
		this.onopen?.({});
	}
	_frame(msg) {
		this.onmessage?.({ data: JSON.stringify(msg) });
	}
	_error() {
		this.onerror?.({});
	}
	_remoteClose(code = 1006) {
		this.readyState = 3;
		this.onclose?.({ code });
	}
}

function mkStorage() {
	const m = new Map();
	return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) };
}

function mkSelector(list = [P, B1, B2], storage = mkStorage()) {
	const reg = createEndpointRegistry({ storage });
	reg.setSource((key) => (key === P ? list : undefined));
	return { reg, sel: reg.selectorFor(P), storage };
}

function mk(t, { list, backoff, ...opts } = {}) {
	FakeWS.instances = [];
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { reg, sel, storage } = mkSelector(list);
	const traces = [];
	const conn = createRelayConnection(P, {
		WebSocketImpl: FakeWS,
		endpointSelector: sel,
		backoff: { baseMs: 1000, maxMs: 30000, multiplier: 2, jitter: 0, ...backoff },
		onTrace: (ev, p) => traces.push([ev, p.via]),
		...opts,
	});
	return { conn, reg, sel, storage, traces, urls: () => FakeWS.instances.map((w) => w.url) };
}

test("без списка кандидатов сокет открывается на url, лишних таймеров нет", (t) => {
	FakeWS.instances = [];
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const conn = createRelayConnection(P, { WebSocketImpl: FakeWS, endpointSelector: null });
	conn.connect();
	assert.equal(FakeWS.instances[0].url, P);
	assert.equal(conn.getVia(), P);
	assert.equal(conn.getCandidates(), null);
	t.mock.timers.tick(60_000); // connect-timeout выключен: сокет остаётся в connecting
	assert.equal(conn.getPhase(), "connecting");
	assert.equal(FakeWS.instances.length, 1);
	conn.close();
});

test("основной не ответил за connectTimeoutMs → следующий адрес через короткую паузу; имя relay прежнее", (t) => {
	const { conn, urls } = mk(t);
	conn.connect();
	assert.deepEqual(urls(), [P]);
	t.mock.timers.tick(5999);
	assert.equal(conn.getPhase(), "connecting");
	t.mock.timers.tick(1);
	assert.equal(conn.getPhase(), "backoff");
	assert.equal(conn.getLastClose().reason, "connect-timeout");
	t.mock.timers.tick(250);
	assert.deepEqual(urls(), [P, B1]);
	assert.equal(conn.getUrl(), P); // имя для AUTH/курсоров не меняется
	assert.equal(conn.getVia(), B1);
	FakeWS.instances[1]._open();
	FakeWS.instances[1]._frame(["EOSE", "x"]);
	const snap = conn.getCandidates();
	assert.equal(snap.via, B1);
	assert.equal(snap.candidates[0].state, "cooldown");
	assert.equal(snap.candidates[1].state, "active");
	conn.close();
});

test("ошибка/закрытие основного до open → следующий без ожидания экспоненты", (t) => {
	const { conn, urls } = mk(t);
	conn.connect();
	FakeWS.instances[0]._error();
	FakeWS.instances[0]._remoteClose();
	assert.equal(conn.getPhase(), "backoff");
	t.mock.timers.tick(250);
	assert.deepEqual(urls(), [P, B1]);
	FakeWS.instances[1]._remoteClose();
	t.mock.timers.tick(250);
	assert.deepEqual(urls(), [P, B1, B2]);
	conn.close();
});

test("полный круг без успеха: обычная экспонента, а не цикл без пауз", (t) => {
	const { conn, urls } = mk(t, { list: [P, B1] });
	conn.connect();
	FakeWS.instances[0]._remoteClose();
	t.mock.timers.tick(250);
	FakeWS.instances[1]._remoteClose();
	t.mock.timers.tick(250);
	assert.equal(urls().length, 2);
	t.mock.timers.tick(3750);
	assert.equal(urls().length, 3);
	conn.close();
});

test("open без единого кадра: через 4 с пустой REQ, тишина ещё 10 с — адрес считается мёртвым", (t) => {
	const { conn, urls } = mk(t);
	conn.connect();
	const ws = FakeWS.instances[0];
	ws._open();
	t.mock.timers.tick(3999);
	assert.equal(ws.sent.length, 0);
	t.mock.timers.tick(1);
	assert.equal(ws.sent.length, 1);
	assert.equal(JSON.parse(ws.sent[0])[0], "REQ");
	t.mock.timers.tick(10_000);
	assert.equal(conn.getLastClose().reason, "no-frames");
	t.mock.timers.tick(250);
	assert.deepEqual(urls(), [P, B1]);
	conn.close();
});

test("EOSE на проверочный REQ подтверждает адрес и закрывает подписку", (t) => {
	const { conn, sel } = mk(t);
	conn.connect();
	const ws = FakeWS.instances[0];
	ws._open();
	t.mock.timers.tick(3999);
	t.mock.timers.tick(1);
	const subId = JSON.parse(ws.sent[0])[1];
	ws._frame(["EOSE", subId]);
	assert.deepEqual(JSON.parse(ws.sent[1]), ["CLOSE", subId]);
	assert.equal(sel.snapshot().via, P);
	t.mock.timers.tick(30_000);
	assert.equal(FakeWS.instances.length, 1);
	conn.close();
});

test("рабочее соединение оборвалось: следующая попытка — на лучший известный адрес, обычная пауза", (t) => {
	const { conn, urls } = mk(t);
	conn.connect();
	FakeWS.instances[0]._remoteClose(); // P отказал
	t.mock.timers.tick(250);
	const ws1 = FakeWS.instances[1];
	ws1._open();
	ws1._frame(["AUTH", "ch"]);
	ws1._remoteClose(1006); // рабочий B1 оборвался после кадров — это не отказ B1
	t.mock.timers.tick(250);
	assert.equal(urls().length, 2, "обычная экспонента, не быстрый переход");
	t.mock.timers.tick(5000);
	assert.equal(urls()[2], B1, "P ещё на паузе — возвращаемся на B1");
	conn.close();
});

test("close() до подключения не записывает отказ адреса", (t) => {
	const { conn, sel } = mk(t);
	conn.connect();
	conn.close();
	assert.equal(sel.snapshot().candidates[0].fails, 0);
	t.mock.timers.tick(60_000);
	assert.equal(FakeWS.instances.length, 1);
});

test("NIP-42: AUTH подписывается каноническим адресом, даже если сокет открыт на запасном", (t) => {
	FakeWS.instances = [];
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { sel } = mkSelector();
	const conn = createRelayConnection(P, { WebSocketImpl: FakeWS, endpointSelector: sel, privKey: new Uint8Array(32).fill(7) });
	conn.connect();
	FakeWS.instances[0]._remoteClose();
	t.mock.timers.tick(250);
	const ws = FakeWS.instances[1];
	assert.equal(ws.url, B1);
	ws._open();
	ws._frame(["AUTH", "challenge-1"]);
	const authMsg = ws.sent.map((s) => JSON.parse(s)).find((m) => m[0] === "AUTH");
	assert.ok(authMsg, "ответ AUTH отправлен");
	const tags = authMsg[1].tags;
	assert.deepEqual(tags.find((x) => x[0] === "relay"), ["relay", P]);
	conn.close();
});

test("пул: getMembers показывает via и кандидатов", (t) => {
	FakeWS.instances = [];
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { sel } = mkSelector();
	const pool = createRelayPool([{ url: P, read: true, write: true }], { WebSocketImpl: FakeWS, endpointSelector: sel });
	pool.connect();
	const [m] = pool.getMembers();
	assert.equal(m.url, P);
	assert.equal(m.via, P);
	assert.equal(m.candidates.candidates.length, 3);
	pool.close();
});

test("publishToRelay: основной молчит — тот же вызов уходит на запасной", async (t) => {
	FakeWS.instances = [];
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { sel } = mkSelector([P, B1]);
	const event = { id: "e1", kind: 1, content: "x", created_at: 1, pubkey: "p", tags: [], sig: "s" };
	const p = publishToRelay(P, event, { WebSocketImpl: FakeWS, endpointSelector: sel });
	assert.equal(FakeWS.instances[0].url, P);
	t.mock.timers.tick(6000); // connect-timeout основного
	t.mock.timers.tick(0);
	await Promise.resolve();
	assert.equal(FakeWS.instances.length, 2);
	assert.equal(FakeWS.instances[1].url, B1);
	const ws = FakeWS.instances[1];
	ws._open();
	await Promise.resolve();
	const sent = ws.sent.map((s) => JSON.parse(s));
	assert.equal(sent[0][0], "EVENT");
	ws._frame(["OK", "e1", true, ""]);
	const res = await p;
	assert.ok(res);
});
