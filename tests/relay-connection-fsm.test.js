// Автомат сокета relay (core/transport/relay-connection-machine.js) и его драйвер
// createRelayConnection: таблица, фазы, и найденные ошибки — поздние события старого сокета,
// второй сокет, неснятые таймеры. Сокет и таймеры поддельные.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkMachine } from "../src/core/fsm/check.js";
import { step } from "../src/core/fsm/fsm.js";
import { RELAY_CONNECTION_MACHINE, EXTERNAL_STATE, OPEN_PHASES } from "../src/core/transport/relay-connection-machine.js";
import { createRelayConnection, createRelayPool } from "../src/core/transport/relay-pool.js";

// Поддельный WebSocket. asyncClose — как в браузере: onclose после close() приходит позже
// (по deliverClose()), а не синхронно внутри close().
function fakeWS({ asyncClose = false } = {}) {
	class WS {
		static instances = [];
		constructor(url) {
			this.url = url;
			this.readyState = 0;
			this.sent = [];
			this.closeCalls = 0;
			WS.instances.push(this);
		}
		send(data) {
			if (this.readyState !== 1) throw new Error("socket not open");
			this.sent.push(JSON.parse(data));
		}
		close() {
			this.closeCalls += 1;
			if (this.readyState === 3) return;
			this.readyState = asyncClose ? 2 : 3;
			if (!asyncClose) this.onclose?.({ code: 1000 });
		}
		deliverClose(code = 1000) {
			this.readyState = 3;
			this.onclose?.({ code });
		}
		open() {
			this.readyState = 1;
			this.onopen?.({});
		}
		remoteClose(code = 1006) {
			this.readyState = 3;
			this.onclose?.({ code });
		}
		error() {
			this.onerror?.({});
		}
		message(msg) {
			this.onmessage?.({ data: JSON.stringify(msg) });
		}
		get live() {
			return this.readyState === 0 || this.readyState === 1;
		}
	}
	return WS;
}

const NO_JITTER = { baseMs: 1000, maxMs: 30000, multiplier: 2, jitter: 0 };
const liveSockets = (WS) => WS.instances.filter((s) => s.live);

function connection(WS, extra = {}) {
	const states = [];
	const conn = createRelayConnection("wss://r", {
		WebSocketImpl: WS,
		backoff: NO_JITTER,
		heartbeatIntervalMs: 0,
		onStateChange: (next, prev) => states.push(`${prev}->${next}`),
		...extra,
	});
	return { conn, states };
}

test("таблица: достижимость, без тупиков, каждое событие описано в каждом состоянии", () => {
	assert.deepEqual(checkMachine(RELAY_CONNECTION_MACHINE), []);
	assert.deepEqual(Object.keys(EXTERNAL_STATE).sort(), Object.keys(RELAY_CONNECTION_MACHINE.states).sort());
	assert.deepEqual(new Set(Object.values(EXTERNAL_STATE)), new Set(["disconnected", "connecting", "connected", "authenticating", "subscribed"]));
	for (const p of OPEN_PHASES) assert.ok(RELAY_CONNECTION_MACHINE.states[p], p);
});

test("таблица: основные переходы", () => {
	const go = (from, event, ctx = { autoReconnect: true }) => step(RELAY_CONNECTION_MACHINE, from, event, undefined, ctx);
	assert.equal(go("idle", "CONNECT").to, "connecting");
	assert.equal(go("connecting", "OPEN").to, "connected");
	assert.equal(go("connected", "CLOSE").to, "backoff");
	assert.equal(go("connected", "CLOSE", { autoReconnect: false }).to, "down");
	assert.equal(go("connected", "ERROR").to, "dropped");
	assert.equal(go("dropped", "CLOSE").to, "backoff");
	assert.equal(go("backoff", "RETRY").to, "connecting");
	assert.equal(go("backoff", "CONNECT").to, "connecting");
	assert.equal(go("connected", "AUTH_CHALLENGE").to, "authenticating");
	for (const e of ["AUTH_OK", "AUTH_FAIL", "TIMEOUT"]) assert.equal(go("authenticating", e).to, "connected", e);
	assert.equal(go("subscribed", "ERROR").to, "connected");
	for (const s of Object.keys(RELAY_CONNECTION_MACHINE.states)) assert.equal(go(s, "STOP").to, "closed", s);
	assert.equal(go("closed", "STOP").kind, "ignored");
	for (const s of ["connecting", "connected", "authenticating", "subscribed"]) assert.equal(go(s, "CONNECT").kind, "forbidden", s);
	// поздние события AUTH вне authenticating — ignore, не исключение
	for (const s of ["idle", "connecting", "connected", "backoff", "closed", "down", "dropped"]) {
		for (const e of ["AUTH_OK", "AUTH_FAIL", "TIMEOUT"]) assert.equal(go(s, e).kind, "ignored", `${s} ${e}`);
	}
});

test("полный цикл: фазы и внешние состояния; пауза растёт; таймер паузы — один", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const WS = fakeWS();
	const { conn, states } = connection(WS);
	assert.equal(conn.getPhase(), "idle");
	conn.connect();
	assert.equal(conn.getPhase(), "connecting");
	WS.instances[0].open();
	assert.equal(conn.getPhase(), "connected");
	WS.instances[0].remoteClose(1006);
	assert.equal(conn.getPhase(), "backoff");
	assert.equal(conn.getState(), "disconnected");
	assert.deepEqual(conn.getLastClose().code, 1006);
	t.mock.timers.tick(999);
	assert.equal(WS.instances.length, 1);
	t.mock.timers.tick(1);
	assert.equal(WS.instances.length, 2);
	assert.equal(conn.getPhase(), "connecting");
	WS.instances[1].remoteClose();
	t.mock.timers.tick(1999);
	assert.equal(WS.instances.length, 2, "вторая пауза — 2 с");
	t.mock.timers.tick(1);
	assert.equal(WS.instances.length, 3);
	assert.deepEqual(states, ["disconnected->connecting", "connecting->connected", "connected->disconnected", "disconnected->connecting", "connecting->disconnected", "disconnected->connecting"]);
	t.mock.timers.reset();
});

test("ошибка: close() и сразу connect() — поздний onclose старого сокета не роняет новый и не плодит третий", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const WS = fakeWS({ asyncClose: true });
	const { conn } = connection(WS);
	conn.connect();
	WS.instances[0].open();
	conn.close();
	assert.equal(conn.getPhase(), "closed");
	conn.connect();
	WS.instances[1].open();
	WS.instances[0].deliverClose(1000); // браузер доставил закрытие старого сокета только сейчас
	assert.equal(conn.getPhase(), "connected");
	t.mock.timers.tick(60000);
	assert.equal(WS.instances.length, 2, "переподключения из-за чужого onclose нет");
	assert.equal(liveSockets(WS).length, 1);
	t.mock.timers.reset();
});

test("ошибка: connect() во время паузы — один новый сокет; таймер паузы снят и второго не открывает", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const WS = fakeWS();
	const { conn } = connection(WS);
	conn.connect();
	WS.instances[0].open();
	WS.instances[0].remoteClose();
	assert.equal(conn.getPhase(), "backoff");
	conn.connect();
	assert.equal(WS.instances.length, 2);
	WS.instances[1].open();
	t.mock.timers.tick(60000);
	assert.equal(WS.instances.length, 2);
	assert.equal(conn.getPhase(), "connected");
	t.mock.timers.reset();
});

test("ошибка: ошибка сокета без close, затем wake() — старый сокет закрыт, его поздние события не доходят", () => {
	const WS = fakeWS({ asyncClose: true });
	const seen = [];
	const { conn } = connection(WS);
	conn.addMessageHandler((msg) => seen.push(msg[1]));
	conn.connect();
	WS.instances[0].open();
	WS.instances[0].error();
	assert.equal(conn.getPhase(), "dropped");
	assert.equal(conn.getState(), "disconnected");
	assert.equal(conn.wake(), "reconnect");
	assert.equal(WS.instances.length, 2);
	assert.equal(WS.instances[0].closeCalls, 1, "старый сокет закрыт, а не брошен открытым");
	WS.instances[1].open();
	WS.instances[0].message(["EOSE", "old"]);
	WS.instances[0].deliverClose();
	WS.instances[1].message(["EOSE", "new"]);
	assert.deepEqual(seen, ["new"]);
	assert.equal(conn.getPhase(), "connected");
});

test("ошибка: таймер AUTH после обрыва и поздний AUTH_OK не бросают и не шлют в мёртвый сокет", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const WS = fakeWS();
	const { conn } = connection(WS);
	conn.connect();
	WS.instances[0].open();
	conn.send(["REQ", "s1", {}]);
	conn.reportAuthChallenge();
	WS.instances[0].remoteClose();
	assert.equal(conn.getPhase(), "backoff");
	assert.doesNotThrow(() => conn.reportAuthTimeout());
	assert.doesNotThrow(() => conn.reportAuthOk());
	assert.doesNotThrow(() => conn.reportAuthFail());
	assert.equal(conn.getPhase(), "backoff");
	t.mock.timers.tick(1000);
	WS.instances[1].open();
	const sentBefore = WS.instances[1].sent.length;
	conn.reportAuthOk(); // повторный OK без challenge — подписки уже повторены на open
	assert.equal(WS.instances[1].sent.length, sentBefore, "лишнего повтора REQ нет");
	assert.equal(conn.getPhase(), "connected");
	t.mock.timers.reset();
});

test("close() во время паузы снимает таймер: фаза closed, новых сокетов нет", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const WS = fakeWS();
	const { conn } = connection(WS);
	conn.connect();
	WS.instances[0].remoteClose();
	assert.equal(conn.getPhase(), "backoff");
	conn.close();
	assert.equal(conn.getPhase(), "closed");
	t.mock.timers.tick(120000);
	assert.equal(WS.instances.length, 1);
	assert.equal(conn.wake(), "idle");
	t.mock.timers.reset();
});

test("wake() в паузе: попытка сразу, счётчик паузы сброшен, таймер старой паузы не срабатывает", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const WS = fakeWS();
	const { conn } = connection(WS);
	conn.connect();
	WS.instances[0].remoteClose(); // пауза 1 с
	t.mock.timers.tick(1000);
	WS.instances[1].remoteClose(); // пауза 2 с
	assert.equal(conn.wake(), "reconnect");
	assert.equal(WS.instances.length, 3);
	t.mock.timers.tick(5000);
	assert.equal(WS.instances.length, 3, "снятый таймер не открыл четвёртый сокет");
	WS.instances[2].remoteClose();
	t.mock.timers.tick(1000);
	assert.equal(WS.instances.length, 4, "после wake пауза снова с 1 с");
	t.mock.timers.reset();
});

test("без автопереподключения: закрытие -> down, таймеров нет; wake() открывает снова", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const WS = fakeWS();
	const { conn } = connection(WS, { autoReconnect: false });
	conn.connect();
	WS.instances[0].open();
	WS.instances[0].remoteClose();
	assert.equal(conn.getPhase(), "down");
	t.mock.timers.tick(60000);
	assert.equal(WS.instances.length, 1);
	assert.equal(conn.wake(), "reconnect");
	assert.equal(WS.instances.length, 2);
	t.mock.timers.reset();
});

test("сторож пульса закрывает «зомби»-сокет -> пауза -> одна новая попытка", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const WS = fakeWS();
	const { conn } = connection(WS, { heartbeatIntervalMs: 25000, heartbeatTimeoutMs: 10000 });
	conn.connect();
	WS.instances[0].open();
	t.mock.timers.tick(25000);
	assert.equal(WS.instances[0].sent.at(-1)[0], "REQ", "пульс ушёл");
	t.mock.timers.tick(10000);
	assert.equal(conn.getPhase(), "backoff");
	t.mock.timers.tick(1000);
	assert.equal(WS.instances.length, 2);
	assert.equal(liveSockets(WS).length, 1);
	t.mock.timers.reset();
});

test("повторный close() безвреден; connect() после close() открывает заново", () => {
	const WS = fakeWS();
	const { conn } = connection(WS);
	conn.connect();
	WS.instances[0].open();
	conn.close();
	assert.doesNotThrow(() => conn.close());
	assert.equal(conn.getPhase(), "closed");
	conn.connect();
	assert.equal(conn.getPhase(), "connecting");
	assert.equal(liveSockets(WS).length, 1);
});

test("пул: getMembers отдаёт фазу каждого сокета, агрегат — по-старому", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const WS = fakeWS();
	const pool = createRelayPool(
		[
			{ url: "wss://a", read: true, write: true },
			{ url: "wss://b", read: true, write: true },
		],
		{ WebSocketImpl: WS, backoff: NO_JITTER, heartbeatIntervalMs: 0 },
	);
	pool.connect();
	WS.instances[0].open();
	WS.instances[1].remoteClose();
	assert.deepEqual(
		pool.getMembers().map((m) => [m.url, m.state, m.phase]),
		[
			["wss://a", "connected", "connected"],
			["wss://b", "disconnected", "backoff"],
		],
	);
	assert.equal(pool.getState(), "connected");
	pool.close();
	assert.deepEqual(pool.getMembers().map((m) => m.phase), ["closed", "closed"]);
	t.mock.timers.tick(60000);
	assert.equal(WS.instances.length, 2);
	t.mock.timers.reset();
});
