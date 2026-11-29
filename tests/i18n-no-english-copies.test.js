// 2026-10-21: ~120 ключей во всех 10 «прочих» локалях были копией английского.
// Страж: ключ, совпадающий с en ВО ВСЕХ десяти, — почти наверняка непереведённый.
// Исключения — имена собственные/технические метки и Quick Connect (его тексты
// переводятся отдельно, после живой проверки с пользователем).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const LOCS = ["de", "es", "fr", "it", "ja", "nl", "pl", "pt", "tr", "zh"];
const ALLOW_PREFIX = ["quick.", "download.", "unlock.main.connection."];
const ALLOW = new Set(["app.name", "media.info.hash", "files.kindPdf", "shell.quickConnect", "unlock.main.navTempChat", "unlock.start.server.placeholder"]);

function flat(o, p = "", out = {}) {
	for (const [k, v] of Object.entries(o)) {
		const q = p ? `${p}.${k}` : k;
		if (v && typeof v === "object") flat(v, q, out);
		else out[q] = v;
	}
	return out;
}
const load = (l) => flat(JSON.parse(readFileSync(new URL(`../src/ui/i18n/locales/${l}.json`, import.meta.url), "utf8")));

test("нет ключей, скопированных с английского во все 10 локалей", () => {
	const en = load("en");
	const locs = LOCS.map(load);
	const copied = Object.keys(en).filter((k) => {
		if (ALLOW.has(k) || ALLOW_PREFIX.some((p) => k.startsWith(p))) return false;
		if (!/[A-Za-z]{3,}/.test(String(en[k]).replace(/\{\{[^}]+\}\}/g, ""))) return false;
		return locs.every((d) => d[k] === en[k]);
	});
	assert.deepEqual(copied, []);
});

test("переводы сохраняют плейсхолдеры {{…}}", () => {
	const en = load("en");
	for (const l of LOCS) {
		const d = load(l);
		for (const [k, v] of Object.entries(en)) {
			const ph = (s) => (String(s).match(/\{\{\w+\}\}/g) ?? []).sort().join();
			if (d[k] !== undefined && ph(d[k]) !== ph(v)) assert.fail(`${l}:${k} — плейсхолдеры разошлись`);
		}
	}
});
