import { test } from "node:test";
import assert from "node:assert/strict";
import { createRelayConnection } from "../src/core/transport/relay-pool.js";
import { createPublisher } from "../src/core/transport/publisher.js";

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
}

function setupConnected(options) {
	FakeWebSocket.instances = [];
	const conn = createRelayConnection("ws://test", { WebSocketImpl: FakeWebSocket, ...options });
	conn.connect();
	FakeWebSocket.instances[0]._open();
	return { conn, ws: FakeWebSocket.instances[0] };
}

function ev(id) {
	return { id, kind: 1, created_at: 1, tags: [], content: "", pubkey: "pk", sig: "sig" };
}

test("publish(): накапливает в очереди, флашит по времени (batchWindowMs), шлёт каждое отдельным EVENT", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { conn, ws } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 200, batchSize: 100 });

	pub.publish(ev("a"));
	pub.publish(ev("b"));
	assert.equal(ws.sent.length, 0, "до флаша ничего не отправлено");

	t.mock.timers.tick(200);
	assert.equal(ws.sent.length, 2);
	assert.deepEqual(ws.sent.map((m) => m[0]), ["EVENT", "EVENT"]);
	assert.deepEqual(ws.sent.map((m) => m[1].id), ["a", "b"]);
	t.mock.timers.reset();
});

test("publish(): флаш немедленно при достижении batchSize, не дожидаясь таймера", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { conn, ws } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 200, batchSize: 3 });

	pub.publish(ev("a"));
	pub.publish(ev("b"));
	assert.equal(ws.sent.length, 0);
	pub.publish(ev("c"));
	assert.equal(ws.sent.length, 3, "3-е событие должно триггернуть немедленный флаш по size");
	t.mock.timers.reset();
});

test("flush(): принудительный немедленный сброс очереди", () => {
	const { conn, ws } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 200, batchSize: 100 });
	pub.publish(ev("a"));
	assert.equal(ws.sent.length, 0);
	pub.flush();
	assert.equal(ws.sent.length, 1);
});

test("publish(): promise резолвится по OK от relay через handleMessage", async () => {
	const { conn } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 0, batchSize: 1 });

	const promise = pub.publish(ev("x"));
	pub.handleMessage(["OK", "x", true, ""]);
	const result = await promise;
	assert.deepEqual(result, { ok: true, reason: "" });
});

test("publish({requiredWriteUrl}): OK другого релея не закрывает ожидание, OK нужного — закрывает", async () => {
	const { conn } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 0, batchSize: 1 });
	let settled = false;
	const promise = pub.publish(ev("x"), { requiredWriteUrl: "wss://isle.example/relay" }).then((result) => {
		settled = true;
		return result;
	});
	assert.equal(pub.handleMessage(["OK", "x", true, ""], "wss://official.example"), false);
	await Promise.resolve();
	assert.equal(settled, false);
	assert.equal(pub.handleMessage(["OK", "x", true, ""], "wss://isle.example/relay/"), true);
	assert.deepEqual(await promise, { ok: true, reason: "" });
});

test("publish({requiredWriteUrl}): ok:false с нужного релея резолвится сразу", async () => {
	const { conn } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 0, batchSize: 1 });
	const promise = pub.publish(ev("x"), { requiredWriteUrl: "wss://isle.example" });
	assert.equal(pub.handleMessage(["OK", "x", false, "blocked"], "wss://isle.example"), true);
	assert.deepEqual(await promise, { ok: false, reason: "blocked" });
});

test("publish({requiredWriteUrl}) без sourceUrl принимает OK одного соединения", async () => {
	const { conn } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 0, batchSize: 1 });
	const promise = pub.publish(ev("x"), { requiredWriteUrl: "wss://isle.example" });
	assert.equal(pub.handleMessage(["OK", "x", true, ""]), true);
	assert.deepEqual(await promise, { ok: true, reason: "" });
});

test("handleMessage: OK с id, не относящимся к очереди publisher'а — не перехватывается (false)", () => {
	const { conn } = setupConnected();
	const pub = createPublisher(conn);
	assert.equal(pub.handleMessage(["OK", "unknown-id", true, ""]), false);
	assert.equal(pub.handleMessage(["EVENT", "sub1", {}]), false);
});

// Найдено живой проверкой (Rooms, этап 3, два реальных браузерных таба): close()
// соединения между publish() и отложенным flush() — connection.send() бросает
// синхронно из setTimeout-колбэка, роняя вкладку необработанным исключением.
test("flush(): connection.send() бросает (соединение закрыто между publish и flush) -> publish() reject, не необработанное исключение", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { conn, ws } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 200, batchSize: 100 });

	const promise = pub.publish(ev("a"));
	conn.close(); // ws.readyState -> 3 (closed), send() ниже бросит

	assert.doesNotThrow(() => t.mock.timers.tick(200), "flush() не должен пробрасывать исключение наружу");
	await assert.rejects(promise, /недоступен в состоянии/);
	t.mock.timers.reset();
});

test("flush(): одно событие батча бросает при send(), остальные всё равно уходят", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { conn, ws } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 200, batchSize: 100 });

	const promiseA = pub.publish(ev("a"));
	// Подменяем send() так, чтобы бросало РОВНО для события "a", остальные проходят —
	// имитирует частичный сбой, не полное закрытие соединения.
	const originalSend = conn.send;
	conn.send = (msg) => {
		if (msg[1]?.id === "a") throw new Error("симулированный сбой отправки");
		return originalSend(msg);
	};
	pub.publish(ev("b"));

	t.mock.timers.tick(200);
	await assert.rejects(promiseA, /симулированный сбой/);
	assert.deepEqual(
		ws.sent.map((m) => m[1].id),
		["b"],
		"b всё равно ушло, несмотря на сбой a",
	);
	t.mock.timers.reset();
});

// Этап 2 (MESSAGE-DELIVERY-TZ.md, З2.2, приёмка) — H2 (MESSAGE-DELIVERY-
// AUDIT-BRIEFING.md, tests/harness/h2-publish-hang-repro.mjs доказал живьём):
// EVENT реально уходит на relay (send() не бросает — "зомби"-сокет), "OK" не
// приходит никогда. До этого этапа promise висел бесконечно без единого
// таймера — теперь у КАЖДОГО publish() есть срок по умолчанию.
test("publish(): EVENT отправлен, OK не приходит -> отклоняется по истечении срока (timeoutMs), код 'timeout'", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { conn, ws } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 0, batchSize: 1, timeoutMs: 15000 });

	const promise = pub.publish(ev("a"));
	assert.equal(ws.sent.length, 1, "EVENT реально ушёл на 'relay'");

	t.mock.timers.tick(14999);
	let settled = false;
	promise.then(
		() => (settled = true),
		() => (settled = true),
	);
	await Promise.resolve();
	assert.equal(settled, false, "1мс до срока — всё ещё не settled");

	t.mock.timers.tick(1);
	await assert.rejects(promise, (err) => {
		assert.equal(err.code, "timeout");
		return true;
	});
	// Запоздалый OK после истечения срока не должен ничего сломать (pending уже
	// очищен) — handleMessage должен вернуть false, не найти запись.
	assert.equal(pub.handleMessage(["OK", "a", true, ""]), false, "pending уже очищен по таймауту — поздний OK не перехватывается");
	t.mock.timers.reset();
});

test("таймаут OK зовёт onTimeout один раз, чтобы снаружи закрыть зомби-сокет", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { conn } = setupConnected();
	let drops = 0;
	const pub = createPublisher(conn, { batchWindowMs: 0, batchSize: 1, timeoutMs: 1000, onTimeout: () => { drops += 1; } });
	const promise = pub.publish(ev("a"));
	t.mock.timers.tick(1000);
	await assert.rejects(promise, (err) => err.code === "timeout");
	assert.equal(drops, 1);
	t.mock.timers.reset();
});

// Этап 2 (З2.2, приёмка) — "обрыв WS между EVENT и OK -> отклонение с причиной
// disconnected": rejectAll() — то, чем transport.js/room-transport.js реагируют
// на переход соединения в "disconnected" (не ждать по 15с каждый зависший
// publish, если сокет уже точно мёртв).
test("rejectAll(): все незавершённые publish() отклоняются немедленно с кодом 'disconnected', pending гарантированно очищается", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { conn } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 0, batchSize: 1, timeoutMs: 15000 });

	const promiseA = pub.publish(ev("a"));
	const promiseB = pub.publish(ev("b"));

	pub.rejectAll("disconnected", "связь потеряна");

	await assert.rejects(promiseA, (err) => {
		assert.equal(err.code, "disconnected");
		return true;
	});
	await assert.rejects(promiseB, (err) => err.code === "disconnected");
	// Запоздалый OK после rejectAll() не находит запись — pending пуст.
	assert.equal(pub.handleMessage(["OK", "a", true, ""]), false);
	assert.equal(pub.handleMessage(["OK", "b", true, ""]), false);
	t.mock.timers.reset();
});

test("rejectAll(): вызванный без единого pending publish() — no-op, не бросает", () => {
	const { conn } = setupConnected();
	const pub = createPublisher(conn);
	assert.doesNotThrow(() => pub.rejectAll("disconnected"));
});
