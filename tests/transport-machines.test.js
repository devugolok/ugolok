// Автоматы транспорта (docs/fsm.md): таблицы проходят проверку, переходы — как описано.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMachine } from "../src/core/fsm/fsm.js";
import { checkMachine } from "../src/core/fsm/check.js";
import { RELAY_LINK_MACHINE, poolEvent } from "../src/ui/signals/transport/machines/relay-link.js";
import { OUTBOX_MACHINE } from "../src/ui/signals/transport/machines/outbox.js";
import { LOGIN_MACHINE, createConnectSession } from "../src/ui/signals/connect-session.js";
import { deriveTransportStatus } from "../src/ui/signals/transport/supervisor.js";

test("таблицы автоматов транспорта: достижимость, без тупиков, все события описаны в каждом состоянии", () => {
	for (const def of [RELAY_LINK_MACHINE, OUTBOX_MACHINE, LOGIN_MACHINE]) assert.deepEqual(checkMachine(def), [], def.id);
});

function relay() {
	const seen = [];
	const resets = [];
	const m = createMachine(RELAY_LINK_MACHINE, { context: { pool: null, onPoolState: null, onReset: () => resets.push("reset") }, strict: true });
	return { m, seen, resets, attach: (pool) => m.send("ATTACH", { pool, onPoolState: (s) => seen.push(s) }) };
}

test("связь с relay: первое подключение, обрыв, переподключение; подробное состояние уходит наверх", () => {
	const { m, seen, attach } = relay();
	const pool = {};
	attach(pool);
	assert.equal(m.current, "connecting");
	poolEvent(m, pool, "connecting");
	assert.equal(m.current, "connecting");
	poolEvent(m, pool, "connected");
	assert.equal(m.current, "connected");
	poolEvent(m, pool, "authenticating");
	poolEvent(m, pool, "subscribed");
	assert.equal(m.current, "connected");
	poolEvent(m, pool, "disconnected");
	assert.equal(m.current, "reconnecting");
	poolEvent(m, pool, "connecting");
	assert.equal(m.current, "reconnecting");
	poolEvent(m, pool, "connected");
	assert.equal(m.current, "connected");
	assert.deepEqual(seen, ["connecting", "connected", "authenticating", "subscribed", "disconnected", "connecting", "connected"]);
});

test("связь с relay (47c645f): позднее закрытие старого пула при смене relay — не переход, наверх не уходит", () => {
	const { m, seen, resets, attach } = relay();
	const oldPool = {};
	const newPool = {};
	attach(oldPool);
	poolEvent(m, oldPool, "connected");
	m.send("SWITCH");
	assert.equal(m.current, "switching");
	assert.equal(poolEvent(m, oldPool, "disconnected").kind, "ignored");
	attach(newPool);
	poolEvent(m, newPool, "connected");
	seen.length = 0;
	const r = poolEvent(m, oldPool, "disconnected"); // старый сокет закрылся совсем поздно
	assert.equal(r.kind, "ignored");
	assert.equal(m.current, "connected");
	assert.deepEqual(seen, []);
	assert.deepEqual(resets, ["reset"]);
});

test("связь с relay: STALE игнорируется в каждом состоянии таблицы", () => {
	for (const state of Object.keys(RELAY_LINK_MACHINE.states)) {
		const def = { ...RELAY_LINK_MACHINE, initial: state };
		const m = createMachine(def, { context: { pool: {} }, strict: true });
		assert.equal(m.send("STALE", { state: "disconnected" }).kind, "ignored", state);
		assert.equal(m.current, state);
	}
});

test("связь с relay: выход (STOP) из любого состояния — disconnected и сброс connState", () => {
	const { m, resets, attach } = relay();
	const pool = {};
	attach(pool);
	poolEvent(m, pool, "connected");
	m.send("STOP");
	assert.equal(m.current, "disconnected");
	assert.equal(m.context.pool, null);
	assert.deepEqual(resets, ["reset"]);
});

function outbox({ connected = true, publisher = true } = {}) {
	const passes = [];
	let finish = null;
	const ctx = {
		gen: 0,
		canSend: () => connected && publisher,
		hasPublisher: () => publisher,
		drain: () => {
			passes.push("pass");
			return new Promise((r) => (finish = r));
		},
	};
	const m = createMachine(OUTBOX_MACHINE, { context: ctx, strict: true });
	return {
		m,
		passes,
		finish: async () => {
			finish?.();
			await new Promise((r) => setTimeout(r, 0));
		},
		set: (o) => ((connected = o.connected ?? connected), (publisher = o.publisher ?? publisher)),
	};
}

test("очередь: DRAIN при связи — проход; повторный DRAIN во время прохода склеивается; DONE — idle", async () => {
	const o = outbox();
	o.m.send("DRAIN");
	assert.equal(o.m.current, "sending");
	o.m.send("DRAIN");
	o.m.send("LINK_UP");
	assert.deepEqual(o.passes, ["pass"]);
	await o.finish();
	assert.equal(o.m.current, "idle");
});

test("очередь: без связи проход не запускается (попытки не тратятся) — ждёт LINK_UP", async () => {
	const o = outbox({ connected: false });
	o.m.send("DRAIN");
	assert.equal(o.m.current, "waiting-for-connection");
	o.m.send("DRAIN");
	assert.deepEqual(o.passes, []);
	o.set({ connected: true });
	o.m.send("LINK_UP");
	assert.equal(o.m.current, "sending");
	assert.deepEqual(o.passes, ["pass"]);
	await o.finish();
	assert.equal(o.m.current, "idle");
});

test("очередь: сброс сеанса во время прохода — поздний DONE старого прохода игнорируется", async () => {
	const o = outbox();
	o.m.send("DRAIN");
	o.m.send("STOP");
	assert.equal(o.m.current, "idle");
	o.m.send("DRAIN");
	assert.equal(o.m.current, "sending");
	assert.equal(o.m.send("DONE", { gen: 0 }).kind, "ignored");
	assert.equal(o.m.current, "sending");
	await o.finish();
	assert.equal(o.m.current, "idle");
});

test("очередь: LINK_UP без издателя (первое подключение до конца входа) — ничего", () => {
	const o = outbox({ publisher: false });
	o.m.send("LINK_UP");
	assert.equal(o.m.current, "idle");
	assert.deepEqual(o.passes, []);
});

test("вход: прерванный вход + «связь вернулась» → довести вход; готовый → разбудить; идущий → разбудить", async () => {
	const s = createConnectSession();
	assert.equal(s.machine.current, "locked");
	assert.equal(s.decide("RESUME", "pk"), null);
	s.bump();
	const failing = s.track("pk", Promise.reject(new Error("relay молчал 8 с")));
	assert.equal(s.machine.current, "logging-in");
	assert.equal(s.decide("RESUME", "pk"), "wake");
	await failing.catch(() => {});
	assert.equal(s.machine.current, "login-interrupted");
	assert.equal(s.decide("LINK_UP", "pk"), "login");
	assert.equal(s.decide("RESUME", "pk"), "login");
	assert.equal(s.decide("RESUME", "другой"), null);
	s.bump();
	const epoch = s.token();
	const ok = s.track("pk", Promise.resolve());
	s.markReady(epoch);
	await ok;
	assert.equal(s.machine.current, "ready");
	assert.equal(s.decide("RESUME", "pk"), "wake");
	assert.equal(s.decide("LINK_UP", "pk"), null, "пул сам переподключился после готового входа — вход не нужен");
	s.bump();
	assert.equal(s.machine.current, "locked");
});

test("сводный статус транспорта из трёх автоматов", () => {
	const st = (relay, login, out = "idle", synced = true) => deriveTransportStatus({ relay, login, outbox: out, synced });
	assert.equal(st("disconnected", "locked"), "offline");
	assert.equal(st("switching", "locked"), "switching");
	assert.equal(st("connecting", "logging-in"), "connecting");
	assert.equal(st("connected", "logging-in"), "logging-in");
	assert.equal(st("connected", "login-interrupted"), "login-interrupted");
	assert.equal(st("reconnecting", "ready"), "reconnecting");
	assert.equal(st("connected", "ready", "idle", false), "syncing");
	assert.equal(st("connected", "ready", "sending"), "sending");
	assert.equal(st("connected", "ready", "waiting-for-connection"), "online");
	assert.equal(st("connected", "ready"), "online");
});
