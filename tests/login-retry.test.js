import { test } from "node:test";
import assert from "node:assert/strict";
import { createLoginRetry } from "../src/ui/signals/login-retry.js";

function fakeTimers() {
	const timers = [];
	return {
		timers,
		setTimer: (fn, ms) => {
			const t = { fn, ms, cleared: false };
			timers.push(t);
			return t;
		},
		clearTimer: (t) => {
			t.cleared = true;
		},
		fireLast: async () => {
			const t = timers.filter((x) => !x.cleared).at(-1);
			t.cleared = true;
			await t.fn();
		},
	};
}

test("повтор входа: паузы растут до потолка, успех сбрасывает счётчик", async () => {
	const ft = fakeTimers();
	let fails = 3;
	let runs = 0;
	const r = createLoginRetry({ run: async () => { runs += 1; if (fails-- > 0) throw new Error("нет"); }, delays: [10, 20, 30], ...ft });
	r.schedule();
	assert.equal(ft.timers.at(-1).ms, 10);
	await ft.fireLast();
	assert.equal(ft.timers.at(-1).ms, 20);
	await ft.fireLast();
	assert.equal(ft.timers.at(-1).ms, 30);
	await ft.fireLast();
	assert.equal(ft.timers.at(-1).ms, 30, "потолок");
	await ft.fireLast();
	assert.equal(runs, 4);
	assert.equal(r.pending(), false);
	r.schedule();
	assert.equal(ft.timers.at(-1).ms, 10, "после успеха — снова с первой паузы");
});

test("now(): попытка сразу, без ожидания паузы; во время попытки второй не запускает", async () => {
	const ft = fakeTimers();
	let runs = 0;
	let release;
	const r = createLoginRetry({ run: () => { runs += 1; return new Promise((res) => (release = res)); }, ...ft });
	r.schedule();
	r.now();
	assert.equal(runs, 1);
	assert.ok(ft.timers[0].cleared, "отложенная попытка снята");
	r.now();
	assert.equal(runs, 1, "уже идёт — не дублировать");
	release();
	await new Promise((res) => setImmediate(res));
	assert.equal(r.pending(), false);
});

test("cancel(): отложенная попытка не выполняется", () => {
	const ft = fakeTimers();
	let runs = 0;
	const r = createLoginRetry({ run: async () => { runs += 1; }, ...ft });
	r.schedule();
	r.cancel();
	assert.ok(ft.timers[0].cleared);
	assert.equal(runs, 0);
});
