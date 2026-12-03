import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Светлая тема «Сливочный»: свой луч и БЕЗ пылинок (на светлом они читались пятнами как на
// старой газете); дешёвые правила анимации света не должны потеряться.
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const start = read("../src/styles/screens/start.css");

test("start.css: в светлой теме пылинок нет — и для явной, и для системной светлой темы", () => {
	assert.match(start, /html\[data-theme="light"\] \{[^}]*--start-dust: none;/);
	assert.match(start, /@media \(prefers-color-scheme: light\) \{\s*html:not\(\[data-theme\]\) \{[^}]*--start-dust: none;/);
	// тёмная тема пылинки сохраняет: общее правило display не выключает их безусловно
	assert.match(start, /display: var\(--start-dust, var\(--start-light-display, block\)\)/);
});

test("start.css: у светлой темы свой луч (мягкая кромка), у тёмной прежний", () => {
	assert.match(start, /--start-beam-light:/);
	assert.match(start, /--start-beam-mask-light:/);
	assert.match(start, /\.auth-layout--light::before \{\s*background: var\(--start-beam\);\s*mask-image: var\(--start-beam-mask\);/);
});

test("start.css: дешёвая анимация — только transform/opacity, пауза в скрытой вкладке, рубильник, reduced-motion", () => {
	for (const name of ["start-light-breathe", "start-dust-twinkle", "start-dust-drift"]) {
		const m = start.match(new RegExp(`@keyframes ${name} \\{([\\s\\S]*?)\\n\\}\\n`));
		assert.ok(m, `нет @keyframes ${name}`);
		const props = [...m[1].matchAll(/^\s+([a-z-]+):/gm)].map((x) => x[1]);
		for (const p of props) assert.ok(p === "transform" || p === "opacity", `${name}: свойство ${p}`);
	}
	assert.match(start, /html\[data-light-paused\] \{\s*--start-light-play: paused;/);
	assert.match(start, /html\[data-start-light="off"\] \{\s*--start-light-display: none;/);
	assert.match(start, /@media \(prefers-reduced-motion: no-preference\)/);
	assert.match(start, /@media \(prefers-reduced-motion: reduce\)/);
});

test("кнопка и поля: края градиента и фон поля — токены, а не жёлтый hue+23 в светлой теме", () => {
	const btn = read("../src/styles/components/btn.css");
	const min = read("../src/styles/minimal.css");
	assert.match(btn, /var\(--btn-hi\) 0%/);
	assert.match(btn, /var\(--btn-lo\) 100%/);
	assert.match(min, /--btn-hi: light-dark\(\s*oklch\(from var\(--accent\) calc\(l \+ 0\.02\) c calc\(h \+ 4\)\)/);
	assert.match(min, /--field: light-dark\(var\(--field-light\), var\(--field-dark\)\)/);
});

test("start.css: лист «Состояние Уголка» — текст строки по началу (RTL-safe), статус по концу", () => {
	const row = start.match(/\n\.svc \{([^}]*)\}/);
	assert.ok(row, "нет .svc");
	assert.match(row[1], /grid-template-columns: auto 1fr auto;/);
	assert.match(row[1], /text-align: start;/);
	assert.match(start.match(/\n\.svc__name \{([^}]*)\}/)[1], /text-align: start;/);
	assert.match(start.match(/\n\.svc__val \{([^}]*)\}/)[1], /justify-self: end;/);
	assert.doesNotMatch(row[1], /text-align: (left|right|center)/);
});
