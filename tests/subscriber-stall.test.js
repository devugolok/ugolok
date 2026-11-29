import { test } from "node:test";
import assert from "node:assert/strict";
import { createRelayConnection } from "../src/core/transport/relay-pool.js";
import { createSubscriber } from "../src/core/transport/subscriber.js";
import { createResilientVerify } from "../src/core/transport/resilient-verify.js";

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

function setupConnected() {
	FakeWebSocket.instances = [];
	const conn = createRelayConnection("ws://test", { WebSocketImpl: FakeWebSocket });
	conn.connect();
	FakeWebSocket.instances[0]._open();
	return { conn, ws: FakeWebSocket.instances[0] };
}

function ev(id) {
	return { id, kind: 1, created_at: 1, tags: [], content: "", pubkey: "pk", sig: "sig" };
}

function acceptAllVerify(events) {
	return events.map(() => true);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Живой баг 2026-10-20: открытый чат не получал новых сообщений. Один зависший
// шаг (verifyBatch воркера или onBatch) навсегда останавливал цепочку подписки.
test("зависший шаг не держит подписку дольше stepTimeoutMs: следующий батч доходит", async () => {
	const delivered = [];
	const stalls = [];
	const { conn } = setupConnected();
	const sub = createSubscriber(conn, {
		batchSize: 1,
		stepTimeoutMs: 30,
		onStall: (kind) => stalls.push(kind),
		verifyBatch: async (events) => {
			if (events[0].id === "hung") await new Promise(() => {});
			return events.map(() => true);
		},
		onBatch: async (events) => delivered.push(events[0].id),
	});
	sub.subscribe("chat", [{}]);
	sub.handleMessage(["EVENT", "chat", ev("hung")]);
	sub.handleMessage(["EVENT", "chat", ev("fresh")]);
	await sleep(10);
	assert.deepEqual(delivered, [], "пока шаг в сроке — порядок прежний, второй ждёт");
	await sleep(60);
	assert.deepEqual(delivered, ["fresh"]);
	assert.deepEqual(stalls, ["timeout"]);
});

test("повторная подписка отбрасывает хвост, застрявший дольше stuckChainMs", async () => {
	let t = 1000;
	const delivered = [];
	const stalls = [];
	const { conn } = setupConnected();
	const sub = createSubscriber(conn, {
		batchSize: 1,
		stepTimeoutMs: 60_000,
		stuckChainMs: 5_000,
		now: () => t,
		onStall: (kind) => stalls.push(kind),
		verifyBatch: async (events) => {
			if (events[0].id === "hung") await new Promise(() => {});
			return events.map(() => true);
		},
		onBatch: async (events) => delivered.push(events[0].id),
	});
	sub.subscribe("chat", [{}]);
	sub.handleMessage(["EVENT", "chat", ev("hung")]);
	await sleep(5);
	sub.unsubscribe("chat");
	t += 6_000; // хвост висит 6 с > stuckChainMs
	sub.subscribe("chat", [{}]);
	sub.handleMessage(["EVENT", "chat", ev("after-resubscribe")]);
	await sleep(10);
	assert.deepEqual(delivered, ["after-resubscribe"]);
	assert.deepEqual(stalls, ["stuck-chain-dropped"]);
});

test("свежий хвост (моложе stuckChainMs) по-прежнему соблюдается — порядок 392edf5 не сломан", async () => {
	let release;
	const gate = new Promise((r) => (release = r));
	const delivered = [];
	const { conn } = setupConnected();
	const sub = createSubscriber(conn, {
		batchSize: 1,
		now: () => 0,
		verifyBatch: async (events) => {
			if (events[0].id === "slow") await gate;
			return events.map(() => true);
		},
		onBatch: async (events) => delivered.push(events[0].id),
	});
	sub.subscribe("chat", [{}]);
	sub.handleMessage(["EVENT", "chat", ev("slow")]);
	await sleep(5);
	sub.unsubscribe("chat");
	sub.subscribe("chat", [{}]);
	sub.handleMessage(["EVENT", "chat", ev("next")]);
	await sleep(5);
	assert.deepEqual(delivered, []);
	release();
	await sleep(5);
	assert.deepEqual(delivered, ["slow", "next"]);
});

test("resilient verify: воркер молчит — батч проверен в главном потоке, воркер на паузе", async () => {
	let workerCalls = 0;
	const fallbacks = [];
	let t = 0;
	const verify = createResilientVerify(
		() => {
			workerCalls++;
			return new Promise(() => {});
		},
		(e) => e.sig === "good",
		{ timeoutMs: 20, cooldownMs: 1000, now: () => t, onFallback: (why) => fallbacks.push(why) },
	);
	assert.deepEqual(await verify([{ sig: "good" }, { sig: "bad" }]), [true, false]);
	assert.deepEqual(fallbacks, ["timeout"]);
	assert.deepEqual(await verify([{ sig: "good" }]), [true]);
	assert.equal(workerCalls, 1, "в паузе воркер не зовётся");
	t = 2000;
	await verify([{ sig: "good" }]);
	assert.equal(workerCalls, 2, "после паузы — снова воркер");
});

test("resilient verify: воркер упал или вернул мусор — главный поток; исправный воркер — его ответ", async () => {
	const crash = createResilientVerify(() => Promise.reject(new Error("worker died")), () => true, { timeoutMs: 50 });
	assert.deepEqual(await crash([{}, {}]), [true, true]);
	const garbage = createResilientVerify(() => Promise.resolve([true]), () => false, { timeoutMs: 50 });
	assert.deepEqual(await garbage([{}, {}]), [false, false]);
	const ok = createResilientVerify(() => Promise.resolve([false, true]), () => true, { timeoutMs: 50 });
	assert.deepEqual(await ok([{}, {}]), [false, true]);
	const throwsMain = createResilientVerify(null, () => {
		throw new Error("boom");
	});
	assert.deepEqual(await throwsMain([{}]), [false]);
});
