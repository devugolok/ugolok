// Общий владелец проверок сервисов (signals/service-health.js): пробы не зависят от того,
// смонтирована ли боковая панель, и не дублируются, сколько бы потребителей ни было.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { acquireHealthOwners, serviceHealthOwnerCount, startHealthRunner, serviceHealth, requestServiceRecheck } from "../src/ui/signals/service-health-core.js";
import { getStateJournal, resetStateJournalForTests } from "../src/core/diag/state-journal.js";

beforeEach(() => resetStateJournalForTests());

test("счётчик владельцев: проверки запускаются один раз и останавливаются с последним владельцем", () => {
	let starts = 0;
	let stops = 0;
	const start = () => {
		starts += 1;
		return () => (stops += 1);
	};
	const a = acquireHealthOwners(start); // приложение (весь сеанс)
	const b = acquireHealthOwners(start); // боковая панель
	assert.equal(starts, 1, "второй владелец не запускает вторые пробы");
	assert.equal(serviceHealthOwnerCount(), 2);
	b();
	b(); // повторное освобождение — без эффекта
	assert.equal(stops, 0, "панель ушла — проверки продолжаются");
	assert.equal(serviceHealthOwnerCount(), 1);
	a();
	assert.equal(stops, 1);
	assert.equal(serviceHealthOwnerCount(), 0);
	assert.deepEqual(Object.keys(serviceHealth.value).sort(), ["blossom", "relay", "turn"]);
});

test("проба сервиса: смена статуса — в сигнал и в журнал; после остановки проб нет", async () => {
	let calls = 0;
	const states = [];
	const stop = startHealthRunner(
		"blossom",
		async () => {
			calls += 1;
			return { ok: true, ms: 42 };
		},
		null,
		{ failThreshold: 2 },
		{ onState: (s) => states.push(s.status), pollMs: 10 },
	);
	await new Promise((r) => setTimeout(r, 35));
	stop();
	const after = calls;
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(calls, after, "таймер снят — утечки опроса нет");
	assert.ok(after >= 2, "опрос шёл по таймеру");
	const health = getStateJournal().filter((e) => e.source === "health");
	assert.equal(health.length, 1, "в журнал — только смена статуса, не каждая проба");
	assert.deepEqual([health[0].subject, health[0].from, health[0].to, health[0].detail.ms], ["blossom", "checking", "ok", 42]);
	assert.equal(states[0], "ok");
});

test("приложение берёт проверки на весь сеанс, панель — только читает тот же сигнал", () => {
	const app = readFileSync(new URL("../src/app.jsx", import.meta.url), "utf8");
	assert.match(app, /useEffect\(\(\) => acquireServiceHealth\(\), \[\]\)/);
	const panel = readFileSync(new URL("../src/ui/components/services-status-panel.jsx", import.meta.url), "utf8");
	assert.doesNotMatch(panel, /probeRelay|probeBlossom|probeIce|setInterval/, "в панели нет своих проб");
	assert.match(panel, /serviceHealth\.value/);
	const wiring = readFileSync(new URL("../src/ui/signals/service-health.js", import.meta.url), "utf8");
	assert.match(wiring, /return acquireHealthOwners\(startAll\)/);
});

test("проба сервиса: одиночный провал — «проверка…» и быстрая перепроверка (таймер снимается при остановке)", async () => {
	const states = [];
	const stop = startHealthRunner("turn", async () => ({ ok: false }), null, { failThreshold: 2 }, { onState: (s) => states.push(`${s.status}/${s.fails}`), pollMs: 60_000 });
	await new Promise((r) => setTimeout(r, 5));
	stop();
	assert.deepEqual(states, ["checking/1"], "один провал из двух — ещё не «недоступен»");
	assert.equal(getStateJournal().length, 0, "статус не сменился — в журнале пусто");
});

// Живой прогон 0.0.27: задержка relay в боковой панели весь сеанс стояла на одном числе.
test("ok-сервис при живой передаче не перемеривается по таймеру, но «Замерить снова» проверяет сразу", async () => {
	let calls = 0;
	let ms = 100;
	const states = [];
	const stop = startHealthRunner(
		"relay",
		async () => {
			calls += 1;
			return { ok: true, ms: ms++ };
		},
		null,
		{ failThreshold: 2, isBusy: () => true },
		{ onState: (s) => states.push(s.ms), pollMs: 10 },
	);
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(calls, 1, "первая проба: статуса ещё нет, пропуск не действует");
	await new Promise((r) => setTimeout(r, 35));
	assert.equal(calls, 1, "ok + передача — по таймеру не перемеряем");
	requestServiceRecheck();
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(calls, 2, "явная просьба — внеочередная проба");
	assert.deepEqual(states, [100, 101], "новое число дошло до сигнала");
	stop();
	requestServiceRecheck();
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(calls, 2, "после остановки просьба ни к чему не приводит");
});

// Решение пользователя 2026-10-22 (нагрузка на сервер): relay не пробуется сам — ни при старте, ни
// раз в 45 с, ни быстрой перепроверкой; только по requestServiceRecheck. Статус — по своему сокету.
test("manual: сетевой пробы нет без явной просьбы; просьба по виду сервиса", async () => {
	let calls = 0;
	const states = [];
	const stop = startHealthRunner("relay", async () => ((calls += 1), { ok: true, ms: 70 + calls }), null, { failThreshold: 2, manual: true, observe: () => null }, { onState: (s) => states.push(`${s.status}/${s.ms}`), pollMs: 10, observeMs: 10 });
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(calls, 0, "ни при старте, ни по таймеру");
	requestServiceRecheck(["blossom"]);
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(calls, 0, "просьба для другого сервиса relay не трогает");
	requestServiceRecheck(["relay"]);
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(calls, 1);
	requestServiceRecheck();
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(calls, 2, "«Замерить снова» без списка — все сервисы");
	assert.deepEqual(states, ["ok/71", "ok/72"]);
	stop();
});

test("manual: провал замера не запускает быструю перепроверку", async () => {
	let calls = 0;
	const stop = startHealthRunner("relay", async () => ((calls += 1), { ok: false }), null, { failThreshold: 2, manual: true, observe: () => null }, { pollMs: 10, observeMs: 10 });
	requestServiceRecheck(["relay"]);
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(calls, 1);
	await new Promise((r) => setTimeout(r, 9_000));
	assert.equal(calls, 1, "через RECHECK_AFTER_FAIL_MS сам не перепробовал");
	stop();
});

test("manual: статус между замерами — по своему сокету (alive — ok с прежним числом, down — недоступен после порога)", async () => {
	let seen = null;
	const states = [];
	const stop = startHealthRunner("relay", async () => ({ ok: true, ms: 90 }), null, { failThreshold: 2, manual: true, observe: () => seen }, { onState: (s) => states.push(`${s.status}/${s.ms}`), pollMs: 10, observeMs: 10 });
	seen = "alive";
	await new Promise((r) => setTimeout(r, 25));
	assert.deepEqual(states, ["ok/null"], "живой сокет — ok без сети, без числа; повторы не дёргают сигнал");
	requestServiceRecheck(["relay"]);
	await new Promise((r) => setTimeout(r, 5));
	await new Promise((r) => setTimeout(r, 25));
	assert.deepEqual(states, ["ok/null", "ok/90"], "число замера сохраняется, пока сокет жив");
	seen = "down";
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(states.at(-1), "bad/null", "сокет закрыт два наблюдения подряд — «недоступен»");
	stop();
});
