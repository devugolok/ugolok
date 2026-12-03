import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setLocale } from "../src/ui/signals/i18n.js";
import { fail, statusText, checkError, okDetailKey, readServiceWorkerStatus } from "../src/ui/screens/diagnostics-status.js";

// Тексты самопроверки экрана «Диагностика» — на языке интерфейса (12 языков), а не русские
// строки исключений.
const LOCALES = ["de", "en", "es", "fr", "it", "ja", "nl", "pl", "pt", "ru", "tr", "zh"];
const load = (l) => JSON.parse(readFileSync(new URL(`../src/ui/i18n/locales/${l}.json`, import.meta.url), "utf8"));

afterEach(() => setLocale("ru"));

test("ключи diagnostics.selfCheck и status.swState есть во всех 12 языках, параметры совпадают", () => {
	const ru = load("ru").diagnostics;
	const params = (s) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
	for (const l of LOCALES) {
		const d = load(l).diagnostics;
		assert.deepEqual(Object.keys(d.selfCheck).sort(), Object.keys(ru.selfCheck).sort(), l);
		for (const k of Object.keys(ru.selfCheck)) assert.deepEqual(params(d.selfCheck[k]), params(ru.selfCheck[k]), `${l}.${k}`);
		assert.deepEqual(Object.keys(d.status.swState).sort(), ["active", "installing", "waiting"], l);
	}
});

test("провал самопроверки показывается на языке интерфейса и переводится заново при смене языка", () => {
	const st = fail(checkError("diagnostics.selfCheck.bootstrapCount", { found: 1 }));
	setLocale("en");
	assert.match(statusText(st), /bootstrap found 1 of 2 expected events/);
	assert.doesNotMatch(statusText(st), /[а-яё]/i);
	setLocale("ru");
	assert.match(statusText(st), /начальная загрузка нашла 1 из 2/);
});

test("успех с подробностью — тоже переводится", () => {
	setLocale("en");
	assert.match(statusText(okDetailKey("diagnostics.selfCheck.okNip06")), /NIP-06 test vector/);
	setLocale("de");
	assert.match(statusText(okDetailKey("diagnostics.selfCheck.okNip06")), /NIP-06-Testvektor/);
});

test("состояние Service Worker — словом языка интерфейса", async () => {
	setLocale("ru");
	const st = await readServiceWorkerStatus({ getRegistration: async () => ({ active: {} }), ready: new Promise(() => {}) });
	assert.match(statusText(st), /активен/);
	setLocale("en");
	assert.match(statusText(st), /active/, "смена языка — слово переводится заново");
});

test("в самопроверке не осталось русских текстов исключений", () => {
	const src = readFileSync(new URL("../src/ui/screens/diagnostics.jsx", import.meta.url), "utf8");
	const offenders = src.split("\n").filter((l) => /new Error\((["`'])[^"`']*[а-яё]/i.test(l));
	assert.deepEqual(offenders, []);
});
