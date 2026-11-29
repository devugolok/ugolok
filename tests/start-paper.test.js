import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { COFFEE_PALETTE } from "../src/ui/theme/palette-presets.js";
import { oklchContrastRatio, isInSrgbGamut, parseOklch } from "./oklch-contrast.js";

// Светлая стартовая «бумажный уют» (NAY-81). Контраст считает tests/oklch-contrast.js
// (WCAG), не на глаз. Тёмная тема эти токены не видит: фолбэк плитки — прежний диван.

const start = readFileSync(new URL("../src/styles/screens/start.css", import.meta.url), "utf8");
const paperBlock = start.match(/\.auth-layout--paper \{([^}]*)\}/)[1];
const token = (name) => {
	const m = paperBlock.match(new RegExp(`${name}:\\s*(oklch\\([^)]*\\))`));
	assert.ok(m, `в .auth-layout--paper нет ${name}`);
	return parseOklch(m[1]);
};

const page = token("--start-paper");
const left = token("--start-paper-deep");
const right = token("--start-paper-white");
const olive = token("--start-olive");
const wash = token("--start-olive-wash");
const ink = parseOklch(COFFEE_PALETTE.light["--fg"]);
const muted = parseOklch(COFFEE_PALETTE.light["--muted"]);
const focus = parseOklch(COFFEE_PALETTE.light["--focus"]);

test("бумажная стартовая: текст и олива проходят WCAG AA на креме, карточках и кружке", () => {
	for (const color of [page, left, right, olive, wash, ink, muted, focus]) {
		assert.ok(isInSrgbGamut(...color), `вне гаммы ${color}`);
	}
	const pairs = [
		["чернила/страница", ink, page, 4.5],
		["чернила/левая", ink, left, 4.5],
		["чернила/правая", ink, right, 4.5],
		["подпись/страница", muted, page, 4.5],
		["подпись/левая", muted, left, 4.5],
		["подпись/правая", muted, right, 4.5],
		["олива/страница", olive, page, 4.5],
		["олива/левая", olive, left, 4.5],
		["олива/правая", olive, right, 4.5],
		["олива/кружок", olive, wash, 3],
		["фокус/страница", focus, page, 3],
		["фокус/левая", focus, left, 3],
		["фокус/правая", focus, right, 3],
	];
	for (const [label, a, b, min] of pairs) {
		const ratio = oklchContrastRatio(a, b);
		assert.ok(ratio >= min, `${label}: ${ratio.toFixed(2)} < ${min}`);
	}
});

test("бумажная стартовая не подменяет диван и не перекрашивает плашку связи", () => {
	assert.match(paperBlock, /--start-tile-main-bg:\s*var\(--start-paper-deep\)/);
	assert.match(start, /radial-gradient\(115% 150% at 0 0, var\(--sofa-hi\)/);
	assert.doesNotMatch(paperBlock, /--warn/);
	assert.match(start, /\.status--warn \{[^}]*background-color:\s*var\(--warn-surface\)/);
});
