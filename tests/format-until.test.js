import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { formatUntil } from "../src/ui/format-until.js";

const now = new Date(2026, 9, 21, 6, 0).getTime();

test("formatUntil: сегодня — только время", () => {
	const s = formatUntil(new Date(2026, 9, 21, 23, 15).getTime(), "ru", now);
	assert.match(s, /23:15/);
	assert.doesNotMatch(s, /окт/);
});

test("formatUntil: завтра — с датой по локали", () => {
	const ru = formatUntil(new Date(2026, 9, 22, 5, 26).getTime(), "ru", now);
	assert.match(ru, /22/);
	assert.match(ru, /окт/);
	assert.match(ru, /05:26/);
	const en = formatUntil(new Date(2026, 9, 22, 5, 26).getTime(), "en", now);
	assert.match(en, /Oct/);
	const nextYear = formatUntil(new Date(2027, 0, 1, 1, 0).getTime(), "ru", new Date(2026, 11, 31, 23, 0).getTime());
	assert.match(nextYear, /2027/);
});

test("nav-groups: «Меня видят до» идёт через formatUntil", () => {
	const src = readFileSync(new URL("../src/ui/components/nav-groups.jsx", import.meta.url), "utf8");
	assert.match(src, /discoverHintVisible", \{ time: formatUntil\(ownVisibleUntil \* 1000, currentLocale\.value\) \}/);
});

test("formatFileDate: сегодня — время, в этом году — день+месяц, раньше — с годом; нет отметки — пусто", async () => {
	const { formatFileDate } = await import("../src/ui/format-until.js");
	const now = new Date(2026, 9, 21, 12, 0).getTime();
	assert.match(formatFileDate(new Date(2026, 9, 21, 9, 5).getTime(), "ru", now), /09:05/);
	const thisYear = formatFileDate(new Date(2026, 2, 3).getTime(), "ru", now);
	assert.match(thisYear, /3/);
	assert.doesNotMatch(thisYear, /2026/);
	assert.match(formatFileDate(new Date(2025, 2, 3).getTime(), "ru", now), /2025/);
	assert.equal(formatFileDate(undefined, "ru", now), "");
});
