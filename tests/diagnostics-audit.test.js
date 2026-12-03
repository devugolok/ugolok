// Аудит экрана «Диагностика» (2026-10-21): статусы проверок переводятся и красятся по виду, а не
// по русскому префиксу строки; сводный статус транспорта не врёт «на связи» при прерванном входе;
// время в отчёте — местное; журнал загрузки показывается на языке интерфейса.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setLocale } from "../src/ui/signals/i18n.js";
import {
	checking,
	ok,
	okText,
	muted,
	progress,
	fail,
	statusText,
	statusTone,
	worstStatus,
	transportTone,
	transportLabel,
	bootLineText,
	bootLineTime,
	localClock,
	transportMachineLines,
	selfCheckRelayUrl,
} from "../src/ui/screens/diagnostics-status.js";
import { logInfo, getBootLog, resetBootLogForTests } from "../src/core/diag/boot-log.js";
import { lwwWinner } from "../src/core/sync/lww.js";

const CYRILLIC = /[А-Яа-яЁё]/;
const LOCALES = ["ru", "en", "es", "de", "ja", "fr", "pt", "it", "nl", "pl", "tr", "zh"];
const load = (l) => JSON.parse(readFileSync(new URL(`../src/ui/i18n/locales/${l}.json`, import.meta.url), "utf8"));

function flat(obj, prefix = "", out = {}) {
	for (const [k, v] of Object.entries(obj)) {
		const key = prefix ? `${prefix}.${k}` : k;
		if (v && typeof v === "object") flat(v, key, out);
		else out[key] = v;
	}
	return out;
}

afterEach(() => setLocale("ru"));

test("статус проверки: текст на языке интерфейса, цвет — по виду статуса", () => {
	setLocale("en");
	assert.equal(statusText(checking()), "checking…");
	assert.equal(statusText(okText("diagnostics.status.dbOpen", { count: 70 })), "open, tables: 70");
	assert.equal(statusText(muted("diagnostics.status.notRun")), "not run yet");
	assert.equal(statusText(progress("diagnostics.status.connecting")), "connecting…");
	assert.equal(statusText(fail(new Error("boom"))), "error: boom");
	assert.equal(statusText(fail("diagnostics.status.cacheEmpty", { name: "c1" })), "error: cache c1 exists but is empty");
	assert.equal(statusText(ok("sign/verify")), "ok (sign/verify)");
	setLocale("ru");
	assert.equal(statusText(fail(new Error("boom"))), "ошибка: boom");
	assert.equal(statusText(okText("diagnostics.status.cacheReady", { name: "c1", count: 2 })), "c1, файлов в кэше: 2");

	assert.equal(statusTone(ok("x")), "var(--good)");
	assert.equal(statusTone(fail(new Error("x"))), "var(--bad)");
	assert.equal(statusTone(checking()), "var(--muted)");
	assert.equal(statusTone(muted("diagnostics.status.skippedDev")), "var(--muted)");
});

test("строка из двух проверок красится по худшей (раньше провал NIP-06 оставался зелёным)", () => {
	const bad = fail(new Error("nip06"));
	assert.equal(worstStatus(bad, ok("keystore")), bad);
	assert.equal(worstStatus(ok("a"), bad), bad);
	assert.equal(worstStatus(ok("a"), checking()).kind, "checking");
	assert.equal(worstStatus(ok("a"), ok("b")).kind, "ok");
});

test("сводный статус: «на связи» только после входа; прерванный вход — предупреждение", () => {
	assert.equal(transportTone("online"), "good");
	assert.equal(transportTone("syncing"), "good");
	assert.equal(transportTone("sending"), "good");
	for (const s of ["connecting", "reconnecting", "switching", "logging-in", "login-interrupted"]) assert.equal(transportTone(s), "warn", s);
	assert.equal(transportTone("offline"), "bad");
	setLocale("en");
	assert.equal(transportLabel("login-interrupted"), "sign-in interrupted, will retry automatically");
	setLocale("ru");
	assert.equal(transportLabel("online"), "на связи");
});

test("все значения сводного статуса (supervisor.js) переведены во всех языках", () => {
	const src = readFileSync(new URL("../src/ui/signals/transport/supervisor.js", import.meta.url), "utf8");
	const body = src.slice(src.indexOf("export function deriveTransportStatus"), src.indexOf("export const transportStatus"));
	const statuses = [...new Set([...body.matchAll(/return "([a-z-]+)"/g)].map((m) => m[1]))];
	assert.ok(statuses.length >= 9, statuses.join(","));
	for (const l of LOCALES) {
		const d = flat(load(l));
		for (const s of statuses) assert.ok(d[`diagnostics.transport.${s}`], `${l}: diagnostics.transport.${s}`);
	}
});

test("журнал загрузки: запись с ключом показывается на языке интерфейса, время — с единицей", () => {
	resetBootLogForTests();
	logInfo("реле: соединение установлено", { key: "bootLog.relayConnected" });
	logInfo("без ключа");
	const [withKey, plain] = getBootLog();
	assert.equal(withKey.message, "реле: соединение установлено");
	setLocale("en");
	assert.equal(bootLineText(withKey), "relay: connected");
	assert.equal(bootLineText(plain), "без ключа");
	assert.match(bootLineTime({ at: 1234 }), /^\+1\.23 s$/);
	setLocale("ru");
	assert.equal(bootLineTime({ at: 1234 }), "+1.23 с");
});

test("все ключи журнала загрузки из кода есть в словарях", () => {
	const files = ["src/main.jsx", "src/core/store/database.js", "src/core/sync/bootstrap.js", "src/core/sync/incremental-sync.js", "src/domain/settings/bootstrap-endpoints.js", "src/ui/signals/auth.js", "src/ui/signals/transport/supervisor.js", "src/ui/signals/transport/login-sequence.js", "src/ui/signals/transport/session.js"];
	const keys = new Set();
	for (const f of files) {
		const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
		for (const m of src.matchAll(/key: ["'](bootLog\.[A-Za-z]+)["']/g)) keys.add(m[1]);
		// Каждая запись в журнал загрузки — с ключом перевода.
		const calls = [...src.matchAll(/\blog(Info|Warn|Error)\(/g)].length;
		const keyed = [...src.matchAll(/\blog(Info|Warn|Error)\([^\n]*key: ["']bootLog\./g)].length;
		assert.equal(keyed, calls, `${f}: запись журнала без ключа перевода`);
	}
	assert.ok(keys.size >= 12, [...keys].join(","));
	for (const l of LOCALES) {
		const d = flat(load(l));
		for (const k of keys) assert.ok(d[k], `${l}: ${k}`);
	}
});

test("в английском словаре экрана диагностики и журнала нет русских строк", () => {
	const en = flat(load("en"));
	const leaks = Object.entries(en).filter(([k, v]) => (k.startsWith("diagnostics.") || k.startsWith("bootLog.")) && CYRILLIC.test(v));
	assert.deepEqual(leaks, []);
});

test("на экране диагностики нет захардкоженного русского текста (кроме внутренних сообщений самопроверок)", () => {
	let src = readFileSync(new URL("../src/ui/screens/diagnostics.jsx", import.meta.url), "utf8");
	src = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
	const leftovers = src
		.split("\n")
		.filter((line) => CYRILLIC.test(line))
		// Внутренние сообщения провалившейся самопроверки (видны только при ошибке, для разработчика).
		.filter((line) => !/throw new Error\(/.test(line) && !/reject\(new Error\(/.test(line))
		// Тестовые данные самопроверок.
		.filter((line) => !/"испорчено"|этап 20, самопроверка/.test(line));
	assert.deepEqual(leftovers, []);
});

test("недоставленные: русская форма числа верная для 1, 2, 5", async () => {
	const { tPlural } = await import("../src/ui/signals/i18n.js");
	setLocale("ru");
	assert.match(tPlural("diagnostics.delivery.undeliverable", 1, { count: 1 }), /^1 сообщение не|^1 сообщение окончательно/);
	assert.match(tPlural("diagnostics.delivery.undeliverable", 2, { count: 2 }), /^2 сообщения окончательно не доставлены/);
	assert.match(tPlural("diagnostics.delivery.undeliverable", 5, { count: 5 }), /^5 сообщений окончательно/);
	setLocale("en");
	assert.match(tPlural("diagnostics.delivery.undeliverable", 1, { count: 1 }), /^1 message was/);
	assert.match(tPlural("diagnostics.delivery.undeliverable", 3, { count: 3 }), /^3 messages were/);
});

test("отчёт: время переходов автоматов местное, а не UTC", () => {
	const at = Date.UTC(2026, 9, 21, 14, 5, 6, 7);
	const d = new Date(at);
	const expected = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:06.007`;
	assert.equal(localClock(at), expected);
	const lines = transportMachineLines({
		status: "login-interrupted",
		relay: { state: "connected", history: [{ at, from: "connecting", event: "OPEN", to: "connected", kind: "transition" }] },
		login: { state: "login-interrupted", history: [{ at, from: "logging-in", event: "FAIL", to: "login-interrupted", kind: "transition" }] },
		outbox: { state: "idle", history: [{ at, from: "idle", event: "LINK_UP", to: "idle", kind: "ignored" }] },
	});
	assert.match(lines[0], /^transport login-interrupted: relay=connected login=login-interrupted outbox=idle \(time UTC[+-]\d\d:\d\d\)$/);
	assert.equal(lines[1], `  ${expected} relay connecting --OPEN--> connected`);
	assert.equal(lines[2], `  ${expected} login logging-in --FAIL--> login-interrupted`);
	assert.equal(lines[3], `  ${expected} outbox idle --LINK_UP--> idle (ignored)`);
});

test("самопроверка транспорта идёт на реле аккаунта, а не на первое из сборки", () => {
	assert.equal(selfCheckRelayUrl([{ url: "wss://mine" }], ["wss://build"]), "wss://mine");
	assert.equal(selfCheckRelayUrl([], ["wss://build"]), "wss://build");
	assert.equal(selfCheckRelayUrl([], []), "ws://127.0.0.1:7777");
});

test("самопроверка «Слияние состояний» ждёт то же, что делает lwwWinner (меньший id при равенстве)", () => {
	// Проверка на экране раньше ждала БОЛЬШИЙ id и показывала ложную ошибку на каждом устройстве.
	const a = { id: "aaa", created_at: 500 };
	const b = { id: "bbb", created_at: 500 };
	assert.equal(lwwWinner(a, b), a);
	assert.equal(lwwWinner(b, a), a);
	const src = readFileSync(new URL("../src/ui/screens/diagnostics.jsx", import.meta.url), "utf8");
	assert.match(src, /lwwWinner\(a, b\) !== a/);
});
