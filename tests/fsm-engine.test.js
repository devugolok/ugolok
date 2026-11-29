import { test } from "node:test";
import assert from "node:assert/strict";
import { createMachine, step } from "../src/core/fsm/fsm.js";
import { checkMachine, allEvents } from "../src/core/fsm/check.js";

// Игрушечная дверь — проверяет только движок.
function doorDef(calls = []) {
	return {
		id: "door",
		initial: "closed",
		final: ["broken"],
		on: { SMASH: "broken" },
		states: {
			closed: {
				on: { OPEN: { target: "open", guard: (ctx) => !ctx.locked }, LOCK: { action: (ctx) => (ctx.locked = true) }, UNLOCK: { action: (ctx) => (ctx.locked = false) } },
				ignore: ["CLOSE"],
				entry: () => calls.push("enter:closed"),
				exit: () => calls.push("exit:closed"),
			},
			open: {
				on: { CLOSE: { target: "closed", action: (_c, p) => calls.push(`close:${p ?? ""}`) } },
				ignore: ["OPEN", "UNLOCK"],
				forbid: ["LOCK"],
				entry: () => calls.push("enter:open"),
				exit: () => calls.push("exit:open"),
			},
			broken: { ignore: ["OPEN", "CLOSE", "LOCK", "UNLOCK", "SMASH"] },
		},
	};
}

test("fsm: переход, exit → action → entry по порядку; состояние — сигнал", () => {
	const calls = [];
	const m = createMachine(doorDef(calls), { context: { locked: false } });
	assert.equal(m.state.value, "closed");
	m.send("OPEN");
	m.send("CLOSE", "ветер");
	assert.deepEqual(calls, ["exit:closed", "enter:open", "exit:open", "close:ветер", "enter:closed"]);
	assert.equal(m.current, "closed");
});

test("fsm: guard не пропустил — событие проигнорировано, состояние прежнее", () => {
	const m = createMachine(doorDef(), { context: { locked: false }, logSize: 10 });
	m.send("LOCK");
	assert.equal(m.context.locked, true);
	assert.equal(m.can("OPEN"), false);
	assert.equal(m.send("OPEN").kind, "ignored");
	assert.equal(m.current, "closed");
	m.send("UNLOCK");
	assert.equal(m.send("OPEN").kind, "transition");
	assert.equal(m.current, "open");
	assert.deepEqual(
		m.history().map((h) => `${h.from}-${h.event}-${h.to}:${h.kind}`),
		["closed-LOCK-closed:transition", "closed-OPEN-closed:ignored", "closed-UNLOCK-closed:transition", "closed-OPEN-open:transition"],
	);
});

test("fsm: переход на месте не зовёт exit/entry", () => {
	const calls = [];
	const m = createMachine(doorDef(calls), { context: {} });
	m.send("LOCK");
	assert.deepEqual(calls, []);
});

test("fsm: ignore — тихо; forbid и неописанное — ошибка в strict, предупреждение без него", () => {
	const m = createMachine(doorDef(), { context: {}, strict: true });
	assert.equal(m.send("CLOSE").kind, "ignored");
	m.send("OPEN");
	assert.throws(() => m.send("LOCK"), /запрещено/);
	assert.throws(() => m.send("FLY"), /не описано/);
	const warned = [];
	const soft = createMachine(doorDef(), { context: {}, onForbidden: (msg) => warned.push(msg) });
	soft.send("OPEN");
	assert.equal(soft.send("LOCK").kind, "forbidden");
	assert.equal(soft.current, "open");
	assert.equal(warned.length, 1);
});

test("fsm: общий переход (def.on) работает из любого состояния", () => {
	const m = createMachine(doorDef(), { context: {} });
	m.send("OPEN");
	m.send("SMASH");
	assert.equal(m.current, "broken");
});

test("fsm: send из action ставится в очередь и выполняется после текущего перехода", () => {
	const seen = [];
	const def = {
		initial: "a",
		states: {
			a: { on: { GO: { target: "b", action: (_c, _p, m) => m.send("NEXT") } } },
			b: { on: { NEXT: "c" }, entry: (_c, _p, m) => seen.push(m.current) },
			c: { on: { GO: "a" } },
		},
	};
	const m = createMachine(def);
	m.send("GO");
	assert.equal(m.current, "c");
	assert.deepEqual(seen, ["b"]);
});

test("fsm: массив кандидатов — первый, чей guard пропустил; step — чистый", () => {
	const def = {
		initial: "x",
		states: { x: { on: { E: [{ target: "y", guard: (_c, n) => n > 1 }, { target: "z" }] } }, y: { on: { E: "x" } }, z: { on: { E: "x" } } },
	};
	assert.equal(step(def, "x", "E", 2).to, "y");
	assert.equal(step(def, "x", "E", 0).to, "z");
	assert.equal(step(def, "y", "NOPE").kind, "forbidden");
});

test("check: правильная таблица — без замечаний; список событий собирается из всей таблицы", () => {
	assert.deepEqual(checkMachine(doorDef()), []);
	assert.deepEqual(allEvents(doorDef()), ["CLOSE", "LOCK", "OPEN", "SMASH", "UNLOCK"]);
});

test("check: находит несуществующую цель, недостижимое состояние, тупик и забытое событие", () => {
	const def = {
		initial: "a",
		states: {
			a: { on: { GO: "b", JUMP: "nowhere" } },
			b: { on: { GO: "b" } },
			lonely: { on: { GO: "a" } },
		},
	};
	const problems = checkMachine(def);
	assert.ok(problems.some((p) => p.includes('"nowhere"')), problems.join("\n"));
	assert.ok(problems.some((p) => p.includes('"lonely" недостижимо')));
	assert.ok(problems.some((p) => p.includes('тупик: из "b"')));
	assert.ok(problems.some((p) => p.includes('"b": событие JUMP')));
});

test("check: событие и в on, и в ignore — противоречие", () => {
	const def = { initial: "a", final: ["a"], states: { a: { on: { E: "a" }, ignore: ["E"] } } };
	assert.ok(checkMachine(def).some((p) => p.includes("и обработано, и в ignore")));
});

test("fsm: ignore состояния перекрывает общий переход (def.on)", () => {
	const def = { initial: "a", final: ["z"], on: { KILL: "z" }, states: { a: {}, z: { ignore: ["KILL"] } } };
	const m = createMachine(def, { strict: true });
	m.send("KILL");
	assert.equal(m.send("KILL").kind, "ignored");
	assert.equal(m.current, "z");
	assert.deepEqual(checkMachine(def), []);
});
