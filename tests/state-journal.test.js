// Журнал состояний (вкладка «Журнал состояний» экрана диагностики, 2026-10-21): общий кольцевой
// буфер переходов всех автоматов, простые объяснения на языке интерфейса, отчёт с местным временем.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { recordState, journalTransitions, getStateJournal, subscribeStateJournal, stateJournalListenerCount, resetStateJournalForTests, JOURNAL_MAX, JOURNAL_SOURCES } from "../src/core/diag/state-journal.js";
import { createMachine } from "../src/core/fsm/fsm.js";
import { OUTBOX_MACHINE } from "../src/ui/signals/transport/machines/outbox.js";
import { EDGE_MACHINE } from "../src/domain/rooms/adapters/mesh-supervisor.js";
import { createRelayPool } from "../src/core/transport/relay-pool.js";
import { setLocale, tPlural } from "../src/ui/signals/i18n.js";
import { explain, stateLabel, stateTone, entryTitle, currentState, filterEntries, journalReportLines, entryClock, zoneLabel } from "../src/ui/screens/diagnostics-journal-format.js";
import { localClock } from "../src/ui/screens/diagnostics-status.js";

const LOCALES = ["ru", "en", "es", "de", "ja", "fr", "pt", "it", "nl", "pl", "tr", "zh"];

beforeEach(() => resetStateJournalForTests());
afterEach(() => setLocale("ru"));

test("журнал: кольцевой буфер, переход «на месте» не пишется, отписка снимает слушателя", () => {
	const seen = [];
	const off = subscribeStateJournal((e) => seen.push(e.to));
	assert.equal(recordState({ source: "relay", from: "a", to: "a" }), null);
	for (let i = 0; i < JOURNAL_MAX + 50; i++) recordState({ source: "outbox", from: `s${i}`, to: `s${i + 1}` });
	const all = getStateJournal();
	assert.equal(all.length, JOURNAL_MAX);
	assert.equal(all.at(-1).to, `s${JOURNAL_MAX + 50}`);
	assert.equal(seen.length, JOURNAL_MAX + 50);
	assert.equal(stateJournalListenerCount(), 1);
	off();
	assert.equal(stateJournalListenerCount(), 0);
	recordState({ source: "relay", from: "x", to: "y" });
	assert.equal(seen.length, JOURNAL_MAX + 50);
});

test("журнал: упавший слушатель не ломает автомат, который пишет", () => {
	subscribeStateJournal(() => {
		throw new Error("экран упал");
	});
	assert.doesNotThrow(() => recordState({ source: "relay", from: "x", to: "y" }));
	assert.equal(getStateJournal().length, 1);
});

test("автомат с journalTransitions пишет только смены состояния (очередь отправки)", async () => {
	const ctx = { gen: 0, canSend: () => false, hasPublisher: () => true, drain: async () => {} };
	const m = createMachine(OUTBOX_MACHINE, { context: ctx, onTransition: journalTransitions("outbox") });
	m.send("DRAIN"); // нет связи → waiting-for-connection
	m.send("DRAIN"); // остаётся ждать: не пишется
	m.send("LINK_UP"); // → sending
	await new Promise((r) => setTimeout(r, 0));
	const rows = getStateJournal().map((e) => `${e.from}>${e.to}:${e.event}`);
	assert.deepEqual(rows, ["idle>waiting-for-connection:DRAIN", "waiting-for-connection>sending:LINK_UP", "sending>idle:DONE"]);
});

test("ребро «Быстрой связи»: собеседник и номер попытки в записи", () => {
	const edge = { attempts: 0, nextAttemptAt: 0 };
	const m = createMachine(EDGE_MACHINE, { context: edge, onTransition: journalTransitions("quick", { subject: "peer1", detail: () => ({ attempts: edge.attempts }) }) });
	m.send("TICK", { phase: "live" });
	m.send("TICK", { phase: "broken", now: 0, reopen: () => (edge.attempts += 1) });
	const [live, reopen] = getStateJournal();
	assert.equal(live.subject, "peer1");
	assert.equal(live.to, "live");
	assert.equal(reopen.to, "opening");
	assert.deepEqual(reopen.detail, { attempts: 1 });
	setLocale("ru");
	assert.equal(explain(reopen), "переподключаемся, попытка 1");
});

test("пул реле запоминает последнее закрытие сокета (код для объяснения «сокет закрыт (1006)»)", () => {
	const instances = [];
	class WS {
		constructor(url) {
			this.url = url;
			this.readyState = 0;
			instances.push(this);
		}
		send() {}
		close() {
			this.readyState = 3;
			this.onclose?.({ code: 1000 });
		}
	}
	const pool = createRelayPool([{ url: "ws://a", read: true, write: true }], { WebSocketImpl: WS, backoff: { baseMs: 60000, maxMs: 60000, jitter: 0 } });
	pool.connect();
	instances[0].readyState = 1;
	instances[0].onopen?.({});
	assert.equal(pool.getMembers()[0].lastClose, null);
	instances[0].readyState = 3;
	instances[0].onclose?.({ code: 1006, reason: "" });
	const lc = pool.getMembers()[0].lastClose;
	assert.equal(lc.code, 1006);
	assert.ok(Date.now() - lc.at < 1000);
	pool.close();
});

test("объяснения: код закрытия с расшифровкой, неизвестный код, без кода", () => {
	setLocale("ru");
	assert.equal(explain({ source: "relay", event: "POOL", to: "reconnecting", detail: { code: 1006 } }), "сокет закрыт (1006: обрыв без закрытия — сеть)");
	assert.equal(explain({ source: "relay", event: "POOL", to: "reconnecting", detail: { code: 4001 } }), "сокет закрыт (4001)");
	assert.equal(explain({ source: "relay", event: "POOL", to: "reconnecting", detail: null }), "связь пропала, пробуем снова");
	setLocale("en");
	assert.equal(explain({ source: "relay", event: "POOL", to: "reconnecting", detail: { code: 1006 } }), "socket closed (1006: dropped without close — network)");
	assert.equal(explain({ source: "health", to: "ok", detail: { ms: 283 } }), "answered in 283 ms");
	assert.equal(explain({ source: "login", event: "FAILED", to: "login-interrupted" }), "sign-in did not finish — connection dropped or the relay did not answer");
	assert.equal(explain({ source: "status", to: "online" }), null);
});

// Все объяснения и подписи состояний существуют во всех языках (отсутствующий ключ t() вернул бы
// сам ключ «diagnostics.…»).
const SAMPLES = [
	...["ATTACH", "SWITCH", "STOP"].map((event) => ({ source: "relay", event, to: "connecting" })),
	{ source: "relay", event: "POOL", to: "connected" },
	...[null, 1000, 1001, 1006, 1008, 1011, 4000].map((code) => ({ source: "relay", event: "POOL", to: "reconnecting", detail: code == null ? null : { code } })),
	...["BEGIN", "READY", "FAILED", "RESET", "RESUME", "LINK_UP"].map((event) => ({ source: "login", event, to: "x" })),
	{ source: "outbox", event: "STOP", to: "idle" },
	{ source: "outbox", event: "DONE", to: "idle" },
	{ source: "outbox", event: "DRAIN", to: "waiting-for-connection" },
	{ source: "outbox", event: "LINK_UP", to: "sending" },
	{ source: "outbox", event: "DRAIN", to: "sending" },
	{ source: "health", to: "ok", detail: { ms: 5 } },
	{ source: "health", to: "bad" },
	{ source: "health", to: "checking" },
	...["live", "recovering", "broken", "closed"].map((to) => ({ source: "quick", event: "TICK", to })),
	{ source: "quick", event: "RETRY", to: "opening" },
	{ source: "quick", event: "TICK", to: "opening", detail: { attempts: 3 } },
];
const STATE_SAMPLES = {
	relay: ["disconnected", "switching", "connecting", "connected", "reconnecting"],
	login: ["locked", "logging-in", "ready", "login-interrupted"],
	outbox: ["idle", "sending", "waiting-for-connection"],
	health: ["checking", "ok", "bad"],
	quick: ["opening", "live", "recovering", "broken", "closed"],
	status: ["offline", "switching", "connecting", "reconnecting", "logging-in", "login-interrupted", "syncing", "sending", "online"],
};

test("все объяснения, подписи состояний и источников переведены во всех 12 языках", () => {
	for (const l of LOCALES) {
		setLocale(l);
		for (const s of SAMPLES) {
			const text = explain(s);
			assert.ok(text && !text.includes("diagnostics."), `${l}: ${JSON.stringify(s)} → ${text}`);
		}
		for (const [source, states] of Object.entries(STATE_SAMPLES)) {
			for (const st of states) assert.ok(!stateLabel(source, st).includes("diagnostics."), `${l}: ${source}.${st}`);
		}
		for (const source of JOURNAL_SOURCES) assert.ok(!entryTitle({ source, subject: source === "health" ? "turn" : null }).includes("diagnostics."), `${l}: ${source}`);
	}
});

test("автоматы в коде не имеют состояний без подписи (таблицы и словарь не разошлись)", async () => {
	const { RELAY_LINK_MACHINE } = await import("../src/ui/signals/transport/machines/relay-link.js");
	const { LOGIN_MACHINE } = await import("../src/ui/signals/connect-session.js");
	const { HEALTH_MACHINE } = await import("../src/ui/components/service-health-state.js");
	const defs = { relay: RELAY_LINK_MACHINE, login: LOGIN_MACHINE, outbox: OUTBOX_MACHINE, health: HEALTH_MACHINE, quick: EDGE_MACHINE };
	for (const [source, def] of Object.entries(defs)) assert.deepEqual(Object.keys(def.states).sort(), [...STATE_SAMPLES[source]].sort(), source);
});

test("формы числа: переходы и собеседники (ru, pl, en)", () => {
	setLocale("ru");
	assert.equal(tPlural("diagnostics.journal.entries", 1, { count: 1 }), "1 переход");
	assert.equal(tPlural("diagnostics.journal.entries", 3, { count: 3 }), "3 перехода");
	assert.equal(tPlural("diagnostics.journal.entries", 11, { count: 11 }), "11 переходов");
	assert.equal(tPlural("diagnostics.journal.peers", 2, { count: 2 }), "2 собеседника");
	assert.equal(tPlural("diagnostics.journal.peers", 5, { count: 5 }), "5 собеседников");
	setLocale("pl");
	assert.equal(tPlural("diagnostics.journal.peers", 1, { count: 1 }), "1 rozmówca");
	assert.equal(tPlural("diagnostics.journal.peers", 2, { count: 2 }), "2 rozmówcy");
	assert.equal(tPlural("diagnostics.journal.peers", 5, { count: 5 }), "5 rozmówców");
	setLocale("en");
	assert.equal(tPlural("diagnostics.journal.entries", 1, { count: 1 }), "1 transition");
	assert.equal(tPlural("diagnostics.journal.entries", 2, { count: 2 }), "2 transitions");
});

test("шапка «Сейчас»: автоматы из самих автоматов, сервисы и собеседники — по последней записи", () => {
	const machines = { status: "login-interrupted", relay: { state: "connected" }, login: { state: "login-interrupted" }, outbox: { state: "idle" } };
	const entries = [
		{ source: "health", subject: "blossom", from: "checking", to: "ok" },
		{ source: "health", subject: "blossom", from: "ok", to: "bad" },
		{ source: "quick", subject: "p1", from: "opening", to: "live" },
		{ source: "quick", subject: "p2", from: "opening", to: "live" },
		{ source: "quick", subject: "p2", from: "live", to: "closed" },
	];
	const now = currentState(machines, entries);
	assert.equal(now.status, "login-interrupted");
	assert.equal(now.login, "login-interrupted");
	assert.deepEqual(now.health, { relay: null, blossom: "bad", turn: null });
	assert.deepEqual(now.peers, [{ peer: "p1", state: "live" }]);
	assert.equal(stateTone("status", "login-interrupted"), "warn");
	assert.equal(stateTone("health", "bad"), "bad");
	assert.equal(stateTone("health", null), "muted");
	assert.equal(filterEntries(entries, "quick").length, 3);
	assert.equal(filterEntries(entries, "all").length, 5);
});

test("время: местное с зоной; запись не сегодняшняя — с датой; отчёт — с миллисекундами", () => {
	const at = new Date(2026, 9, 21, 14, 5, 6, 7).getTime();
	assert.equal(entryClock(at, at + 1000), "14:05:06");
	assert.equal(entryClock(at, at + 86_400_000 * 2), "21.10 14:05:06");
	assert.match(zoneLabel(), /^UTC[+-]\d\d:\d\d$/);
	setLocale("ru");
	const lines = journalReportLines([{ at, source: "relay", subject: null, from: "connected", to: "reconnecting", event: "POOL", detail: { code: 1006 } }]);
	assert.match(lines[0], /^state journal \(1, time UTC[+-]\d\d:\d\d\)$/);
	assert.equal(lines[1], `  ${localClock(at)} relay connected → reconnecting (POOL) — сокет закрыт (1006: обрыв без закрытия — сеть)`);
});

test("надзиратель пишет смену сводного статуса и связи с реле в журнал", () => {
	const src = readFileSync(new URL("../src/ui/signals/transport/supervisor.js", import.meta.url), "utf8");
	assert.match(src, /journalTransitions\("relay"/);
	assert.match(src, /journalTransitions\("outbox"\)/);
	assert.match(src, /recordState\(\{ source: "status"/);
	assert.match(readFileSync(new URL("../src/ui/signals/connect-session.js", import.meta.url), "utf8"), /journalTransitions\("login", \{ detail/);
	assert.match((readFileSync(new URL("../src/ui/signals/service-health.js", import.meta.url), "utf8") + readFileSync(new URL("../src/ui/signals/service-health-core.js", import.meta.url), "utf8")), /recordState\(\{ source: "health"/);
	assert.match(readFileSync(new URL("../src/domain/rooms/adapters/mesh-supervisor.js", import.meta.url), "utf8"), /journalTransitions\("quick"/);
});

test("вход: причина провала попадает в журнал (таймаут / связь / ошибка / не дошёл), текст ошибки — только в отчёт", async () => {
	const { createConnectSession, loginFailureReason } = await import("../src/ui/signals/connect-session.js");
	assert.deepEqual(loginFailureReason(null), { kind: "unfinished" });
	assert.equal(loginFailureReason(new Error('таймаут ожидания состояния соединения (сейчас: "connecting")')).kind, "timeout");
	assert.equal(loginFailureReason(new Error("нет активного соединения — вызовите ensureConnected()")).kind, "network");
	assert.equal(loginFailureReason(new Error("что-то другое")).kind, "error");
	assert.ok(loginFailureReason(new Error("x".repeat(500))).message.length <= 160);

	const session = createConnectSession();
	const wrapped = session.track("pk1", Promise.reject(new Error("fetchFromRelay: таймаут подключения к wss://r")));
	await wrapped.catch(() => {}); // ошибку по-прежнему получает вызывающий
	await Promise.resolve();
	const failed = getStateJournal().find((e) => e.source === "login" && e.event === "FAILED");
	assert.ok(failed, "провал входа записан");
	assert.equal(failed.to, "login-interrupted");
	assert.equal(failed.detail.kind, "timeout");
	setLocale("ru");
	assert.equal(explain(failed), "вход не дошёл до конца — реле не ответило вовремя");
	const report = journalReportLines([failed]).at(-1);
	assert.match(report, /\(FAILED\) — вход не дошёл до конца — реле не ответило вовремя \[fetchFromRelay: таймаут подключения к wss:\/\/r\]$/);

	// connect() завершился без ошибки, но READY не было — «не дошёл до конца», без текста.
	resetStateJournalForTests();
	const s2 = createConnectSession();
	await s2.track("pk2", Promise.resolve());
	const e2 = getStateJournal().find((e) => e.event === "FAILED");
	assert.equal(e2.detail.kind, "unfinished");
	assert.equal(explain(e2), "вход не дошёл до конца — обрыв или реле не ответило");
	for (const l of LOCALES) {
		setLocale(l);
		for (const kind of ["timeout", "network", "error", "unfinished"]) {
			assert.ok(!explain({ source: "login", event: "FAILED", to: "login-interrupted", detail: { kind } }).includes("diagnostics."), `${l}: ${kind}`);
		}
	}
});

test("«Быстрая связь»: смена вида у участника (PEER_VOICE_VIEW) — отдельная запись VIEW, шапку не путает", async () => {
	const { edgeJournal, PEER_VOICE_VIEW, BROKEN_BANNER_AFTER_ATTEMPTS } = await import("../src/domain/rooms/adapters/mesh-supervisor.js");
	const edge = { attempts: 0, nextAttemptAt: 0 };
	const m = createMachine(EDGE_MACHINE, { context: edge, onTransition: edgeJournal("peer1", edge) });
	m.send("TICK", { phase: "live", now: 0 });
	for (let i = 0; i < BROKEN_BANNER_AFTER_ATTEMPTS; i++) {
		m.send("TICK", { phase: "broken", now: -1 });
		m.send("TICK", { phase: "broken", now: 1e12, reopen: () => (edge.attempts += 1) });
	}
	m.send("TICK", { phase: "broken", now: -1 });
	const views = getStateJournal().filter((e) => e.event === "VIEW").map((e) => `${e.from}>${e.to}`);
	assert.deepEqual(views.slice(0, 2), ["connecting>quiet", "quiet>connecting"]);
	assert.equal(views.at(-1), "connecting>lost");
	// Шапка «Сейчас» берёт состояние ребра, не вида.
	const now = currentState({ status: "online", relay: { state: "connected" }, login: { state: "ready" }, outbox: { state: "idle" } }, getStateJournal());
	assert.deepEqual(now.peers, [{ peer: "peer1", state: "broken" }]);
	// Подписи вида есть во всех языках, тона: lost — красный, quiet — зелёный.
	assert.deepEqual(Object.keys(PEER_VOICE_VIEW.states).sort(), ["connecting", "lost", "quiet"]);
	for (const l of LOCALES) {
		setLocale(l);
		for (const v of ["quiet", "connecting", "lost"]) {
			assert.ok(!stateLabel("quick", v).includes("diagnostics."), `${l}: ${v}`);
			assert.ok(!explain({ source: "quick", event: "VIEW", to: v }).includes("diagnostics."), `${l}: why ${v}`);
		}
	}
	assert.equal(stateTone("quick", "lost"), "bad");
	assert.equal(stateTone("quick", "quiet"), "good");
});

test("«Итог»: «на связи, отправляем очередь» в журнале — то же «на связи» (без пустых пар)", async () => {
	const { journalStatus } = await import("../src/ui/signals/transport/supervisor.js");
	assert.equal(journalStatus("sending"), "online");
	assert.equal(journalStatus("syncing"), "syncing");
	assert.equal(journalStatus("login-interrupted"), "login-interrupted");
});

test("подпись сервиса реле — «Реле», не «проверка реле»", () => {
	setLocale("ru");
	assert.equal(entryTitle({ source: "health", subject: "relay" }), "Сервисы · Реле");
	setLocale("en");
	assert.equal(entryTitle({ source: "health", subject: "relay" }), "Services · Relay");
});

test("подпись реле в боковой панели и на входе — та же, что в журнале («Реле» по-русски), во всех языках", () => {
	for (const l of LOCALES) {
		const d = JSON.parse(readFileSync(new URL(`../src/ui/i18n/locales/${l}.json`, import.meta.url), "utf8"));
		assert.equal(d.unlock.main.connection.relayLabel, d.diagnostics.journal.source.relay, l);
	}
	const ru = JSON.parse(readFileSync(new URL("../src/ui/i18n/locales/ru.json", import.meta.url), "utf8"));
	assert.equal(ru.unlock.main.connection.relayLabel, "Реле");
});
