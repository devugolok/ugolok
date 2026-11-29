import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { injectCspMeta } from "../scripts/csp-meta.mjs";
import { COFFEE_PALETTE } from "../src/ui/theme/palette-presets.js";
import { isInSrgbGamut, oklchContrastRatio, oklchToLinearSrgb, parseOklch } from "./oklch-contrast.js";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const head = html.slice(0, html.indexOf("</head>"));
const app = html.slice(html.indexOf('<div id="app">'), html.indexOf("</body>"));
const startCss = readFileSync(new URL("../src/styles/screens/start.css", import.meta.url), "utf8");

/** oklch() из токена → #rrggbb, та же матрица CSS Color 4, что в oklch-contrast.js. */
function oklchToHex(css) {
	const [l, c, h] = parseOklch(css);
	assert.ok(isInSrgbGamut(l, c, h), `вне гаммы ${css}`);
	const bytes = oklchToLinearSrgb(l, c, h).map((channel) => {
		const abs = Math.abs(channel);
		const encoded = abs > 0.0031308 ? Math.sign(channel) * (1.055 * abs ** (1 / 2.4) - 0.055) : 12.92 * channel;
		return Math.round(Math.min(1, Math.max(0, encoded)) * 255)
			.toString(16)
			.padStart(2, "0");
	});
	return `#${bytes.join("")}`;
}

function rgba22(hex) {
	const n = Number.parseInt(hex.slice(1), 16);
	return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, 0.22)`;
}

const paperBlock = startCss.match(/\.auth-layout--paper \{([^}]*)\}/)[1];
const paperToken = (name) => {
	const found = paperBlock.match(new RegExp(`${name}:\\s*(oklch\\([^)]*\\))`));
	assert.ok(found, `нет ${name}`);
	return found[1];
};

const paper = oklchToHex(paperToken("--start-paper"));
const olive = oklchToHex(paperToken("--start-olive"));
const ink = oklchToHex(COFFEE_PALETTE.light["--fg"]);
const night = oklchToHex(COFFEE_PALETTE.dark["--bg"]);
const nightInk = oklchToHex(COFFEE_PALETTE.dark["--fg"]);
const nightMark = oklchToHex(COFFEE_PALETTE.dark["--accent"]);
const nightBtnText = oklchToHex(COFFEE_PALETTE.dark["--accent-contrast"]);
const nightLink = oklchToHex(COFFEE_PALETTE.dark["--accent-ink"]);

test("оболочка загрузки в head без токенов основного CSS", () => {
	assert.match(head, /<style>[\s\S]*\.boot-shell[\s\S]*<\/style>/);
	const bootCss = head.match(/<style>([\s\S]*?)<\/style>/)[1];
	assert.doesNotMatch(bootCss, /var\(--/);
	assert.ok(bootCss.length < 2000, `boot css ${bootCss.length} — должен остаться в head`);
	assert.doesNotMatch(bootCss, /#fbeedc|#de6b3e|#1e1916|#f0895c/i);
});

test("светлая оболочка повторяет бумагу и оливу стартовой, тёмная — палитру кофе", () => {
	const bootCss = head.match(/<style>([\s\S]*?)<\/style>/)[1];
	const lightCss = bootCss.slice(0, bootCss.indexOf("@media (prefers-color-scheme: dark)"));
	const darkCss = bootCss.slice(bootCss.indexOf("@media (prefers-color-scheme: dark)"));
	assert.match(head, new RegExp(`theme-color" content="${paper}" media="\\(prefers-color-scheme: light\\)"`));
	assert.match(head, new RegExp(`theme-color" content="${night}" media="\\(prefers-color-scheme: dark\\)"`));
	for (const hex of [paper, olive, ink, rgba22(olive)]) assert.ok(lightCss.includes(hex), `светлая оболочка без ${hex}`);
	for (const hex of [night, nightInk, nightMark, nightBtnText, rgba22(nightMark)]) {
		assert.ok(darkCss.includes(hex), `тёмная оболочка без ${hex}`);
	}
	assert.doesNotMatch(lightCss, new RegExp(nightMark, "i"));
	const pairs = [
		["чернила/бумага", COFFEE_PALETTE.light["--fg"], paperToken("--start-paper"), 4.5],
		["олива/бумага", paperToken("--start-olive"), paperToken("--start-paper"), 3],
		["белый/олива", "oklch(1 0 0)", paperToken("--start-olive"), 4.5],
		["тёмные чернила/фон", COFFEE_PALETTE.dark["--fg"], COFFEE_PALETTE.dark["--bg"], 4.5],
		["тёмный знак/фон", COFFEE_PALETTE.dark["--accent"], COFFEE_PALETTE.dark["--bg"], 3],
		["текст кнопки/знак", COFFEE_PALETTE.dark["--accent-contrast"], COFFEE_PALETTE.dark["--accent"], 4.5],
		["тёмная ссылка/фон", COFFEE_PALETTE.dark["--accent-ink"], COFFEE_PALETTE.dark["--bg"], 4.5],
	];
	for (const [label, a, b, min] of pairs) {
		const ratio = oklchContrastRatio(parseOklch(a), parseOklch(b));
		assert.ok(ratio >= min, `${label}: ${ratio.toFixed(2)} < ${min}`);
	}
	assert.match(app, new RegExp(`\\.boot-intro a \\{ color: ${ink};`));
	assert.match(app, new RegExp(`\\.boot-intro a \\{ color: ${nightLink};`));
});

test("JS-пользователь не видит описание проекта как первый кадр, noscript его открывает", () => {
	assert.match(app, /id="boot-shell"[^>]*role="status"/);
	assert.match(app, /id="boot-stage">Открываем…/);
	assert.match(app, /<main class="boot-intro">[\s\S]*<h1>Уголок/);
	assert.doesNotMatch(app, /id="boot-shell"[\s\S]*Я здесь впервые/);
	assert.doesNotMatch(html.slice(html.indexOf("boot-shell"), html.indexOf("boot-intro")), /href="\/help/);
	assert.match(app, /<noscript>[\s\S]*class="boot-js-off"[\s\S]*чаты и звонки[\s\S]*JavaScript/);
	assert.match(head, /\.boot-intro\s*\{[^}]*clip-path:\s*inset\(50%\)[^}]*visibility:\s*hidden/);
	assert.match(app, /<noscript>[\s\S]*\.boot-shell\s*\{\s*display:\s*none/);
	assert.doesNotMatch(app, /class="boot-status"/);
	assert.ok(html.indexOf("<h1>") > 0 && html.indexOf("<h1>") < 20_000);
});

test("ранний скрипт оболочки — не module, хеш попадает в CSP", () => {
	assert.match(app, /<script>\s*\(function \(\)/);
	assert.doesNotMatch(app, /<script type="module">\s*\(function \(\)/);
	const injected = injectCspMeta(html);
	const policy = injected.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)[1];
	assert.match(policy.replaceAll("&quot;", '"'), /script-src[^;]*'sha256-/);
});
