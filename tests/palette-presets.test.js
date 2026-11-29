import { test } from "node:test";
import assert from "node:assert/strict";
import { COFFEE_PALETTE } from "../src/ui/theme/palette-presets.js";
import { generatePalette } from "../src/ui/theme/palette-generator.js";
import { oklchContrastRatio, isInSrgbGamut, parseOklch } from "./oklch-contrast.js";

// Готовая палитра «Тёплый свет и кофе» — тот же набор имён токенов, что у генератора,
// и те же пороги контраста: текст 4.5, элементы управления 3 (WCAG 1.4.11).

const themes = [
	["светлая", COFFEE_PALETTE.light],
	["тёмная", COFFEE_PALETTE.dark],
];
const c = (table, name) => parseOklch(table[name]);

test("палитра «Кофе»: ровно те же токены, что выдаёт генератор (плюс --accent-2-hue только в светлой)", () => {
	const gen = generatePalette({ dir: -1, lBg: 0.98, cNeutral: 0.03, accentHue: 52 });
	for (const key of Object.keys(gen)) {
		assert.ok(key in COFFEE_PALETTE.light, `в светлой таблице нет ${key}`);
		if (!key.endsWith("-hue")) assert.ok(key in COFFEE_PALETTE.dark, `в тёмной таблице нет ${key}`);
	}
	for (const key of Object.keys(COFFEE_PALETTE.dark)) assert.ok(key in gen, `лишний токен ${key}`);
});

for (const [label, table] of themes) {
	test(`палитра «Кофе», ${label} тема: контраст текста ≥ 4.5 на всех поверхностях`, () => {
		const surfaces = ["--bg", "--surface", "--surface-raised"].map((n) => [n, c(table, n)]);
		for (const [sn, s] of surfaces) {
			for (const text of ["--fg", "--muted", "--accent-ink", "--bad", "--good", "--info", "--warn-ink"]) {
				const r = oklchContrastRatio(c(table, text), s);
				assert.ok(r >= 4.5, `${text} на ${sn}: ${r.toFixed(2)}`);
			}
		}
		for (const [fill, on] of [["--accent", "--accent-contrast"], ["--accent-2", "--accent-2-contrast"], ["--bad", "--bad-contrast"], ["--warn", "--warn-contrast"], ["--info", "--info-contrast"], ["--sofa-base", "--sofa-fg"], ["--sofa-hi", "--sofa-fg"], ["--sofa-lo", "--sofa-fg"]]) {
			const r = oklchContrastRatio(c(table, on), c(table, fill));
			assert.ok(r >= 4.5, `${on} на ${fill}: ${r.toFixed(2)}`);
		}
		for (const tone of ["good", "warn", "bad", "info"]) {
			const text = tone === "warn" ? "--warn-ink" : `--${tone}`;
			const r = oklchContrastRatio(c(table, text), c(table, `--${tone}-surface`));
			assert.ok(r >= 4.5, `${text} на плашке --${tone}-surface: ${r.toFixed(2)}`);
		}
	});

	test(`палитра «Кофе», ${label} тема: граница поля, фокус и значки ≥ 3`, () => {
		for (const [sn, s] of ["--bg", "--surface", "--surface-raised"].map((n) => [n, c(table, n)])) {
			for (const el of ["--border-strong", "--focus", "--warn", "--accent"]) {
				const r = oklchContrastRatio(c(table, el), s);
				assert.ok(r >= 3, `${el} на ${sn}: ${r.toFixed(2)}`);
			}
		}
	});

	test(`палитра «Кофе», ${label} тема: все цвета внутри гаммы sRGB`, () => {
		for (const [name, value] of Object.entries(table)) {
			if (name.endsWith("-hue")) continue;
			const [l, ch, h] = parseOklch(value.replace(/\s*\/\s*[\d.]+\)/, ")"));
			assert.ok(isInSrgbGamut(l, ch, h), `${name} ${value} вне гаммы`);
		}
	});
}

test("minimal.css: значения до запуска JS совпадают с таблицей «Кофе» (иначе при загрузке цвета мигнут)", async () => {
	const { readFileSync } = await import("node:fs");
	const css = readFileSync(new URL("../src/styles/minimal.css", import.meta.url), "utf8");
	for (const [th, table] of themes.map(([, t], i) => [i === 0 ? "light" : "dark", t])) {
		for (const [name, value] of Object.entries(table)) {
			if (name.endsWith("-hue")) continue;
			assert.ok(css.includes(`${name}-${th}: ${value};`), `minimal.css: нет «${name}-${th}: ${value};»`);
		}
	}
	assert.match(css, /--accent-hue: 52;/);
});

test("палитра «Кофе», светлая тема «Сливочный»: страница почти белая, карточка и поле белые, жёлтого края нет", () => {
	const bg = c(COFFEE_PALETTE.light, "--bg");
	const surface = c(COFFEE_PALETTE.light, "--surface");
	assert.ok(bg[0] >= 0.975 && bg[1] <= 0.012, `--bg ${COFFEE_PALETTE.light["--bg"]}`);
	assert.equal(surface[0], 1);
	assert.equal(COFFEE_PALETTE.light["--field"], COFFEE_PALETTE.light["--surface"]);
	assert.equal(COFFEE_PALETTE.dark["--field"], COFFEE_PALETTE.dark["--bg"]);
	// акцент светлой темы — корица/карамель (hue ≈ 40), не жёлтый (hue 80+)
	const accent = c(COFFEE_PALETTE.light, "--accent");
	assert.ok(accent[2] >= 30 && accent[2] <= 55, `hue акцента ${accent[2]}`);
});
