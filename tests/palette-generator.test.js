import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePalette, PaletteConfigError, serviceHue, SERVICE_ACCENT_GAP } from "../src/ui/theme/palette-generator.js";
import { oklchContrastRatio, isInSrgbGamut, parseOklch } from "./oklch-contrast.js";

// Этап 70 (DESIGN.md/CONTRACTS.md) — исполняемый инвариант И1, не ревью на глаз.
// Перебор сетки допустимых конфигураций, а не отдельные "красивые" примеры —
// именно то доказательство, которого требовало второе сообщение Claude 5 в
// обсуждении с пользователем (перебор + порог контраста, а не мнение).

const LIGHT_RANGE = [0.93, 0.995];
const DARK_RANGE = [0.12, 0.24];

function samplesInRange([min, max], count) {
	const out = [];
	for (let i = 0; i < count; i++) out.push(min + ((max - min) * i) / (count - 1));
	return out;
}

function hueSamples(stepDeg) {
	const out = [];
	for (let h = 0; h < 360; h += stepDeg) out.push(h);
	return out;
}

const hueDistance = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

function* configs() {
	for (const dir of [-1, 1]) {
		const range = dir === 1 ? DARK_RANGE : LIGHT_RANGE;
		for (const lBg of samplesInRange(range, 5)) {
			for (const cNeutral of [0, 0.012, 0.035]) {
				for (const accentHue of hueSamples(5)) {
					yield { dir, lBg, cNeutral, accentHue };
				}
			}
		}
	}
}

test("serviceHue: дефолтный акцент 45 не сдвигает служебные тона с их мест", () => {
	assert.equal(serviceHue("bad", 45), 15);
	assert.equal(serviceHue("warn", 45), 70);
	assert.equal(serviceHue("good", 45), 145);
	assert.equal(serviceHue("info", 45), 265);
});

test("serviceHue: акцент на месте служебного тона — тон отходит, оставаясь в своей семье", () => {
	assert.equal(serviceHue("bad", 15), 350, "клюква при красном акценте уходит в малиновую сторону");
	assert.equal(serviceHue("warn", 70), 95, "янтарь при янтарном акценте уходит к жёлтому");
	assert.equal(serviceHue("info", 265), 290, "сумерки при синем акценте уходят к фиолетовому");
	assert.equal(serviceHue("good", 145), 165);
});

test("serviceHue: для ЛЮБОГО акцента (шаг 1°) служебный тон не ближе 20° к акценту и не уходит из своей семьи", () => {
	// Семья — диапазон, в котором оттенок ещё читается своим цветом (range в SERVICE_TONES).
	const FAMILY = { bad: [-20, 35], warn: [55, 95], good: [125, 165], info: [225, 290] };
	for (let a = 0; a < 360; a++) {
		for (const [name, home] of [["bad", 15], ["warn", 70], ["good", 145], ["info", 265]]) {
			const h = serviceHue(name, a);
			const unwrapped = home + (((h - home + 540) % 360) - 180);
			assert.ok(hueDistance(h, a) >= 20, `акцент ${a}: ${name}=${h} слишком близко`);
			assert.ok(unwrapped >= FAMILY[name][0] && unwrapped <= FAMILY[name][1], `акцент ${a}: ${name}=${h} ушёл из своей семьи`);
			if (hueDistance(home, a) >= SERVICE_ACCENT_GAP) assert.equal(h, home, `акцент ${a}: ${name} сдвинут без нужды`);
		}
	}
});

test("generatePalette: валидация диапазонов — бросает PaletteConfigError, не угадывает", () => {
	assert.throws(() => generatePalette({ dir: 1, lBg: 0.5, cNeutral: 0.012, accentHue: 0 }), PaletteConfigError);
	assert.throws(() => generatePalette({ dir: -1, lBg: 0.5, cNeutral: 0.012, accentHue: 0 }), PaletteConfigError);
	assert.throws(() => generatePalette({ dir: 1, lBg: 0.18, cNeutral: 0.1, accentHue: 0 }), PaletteConfigError);
	assert.throws(() => generatePalette({ dir: 1, lBg: 0.18, cNeutral: 0.012, accentHue: 360 }), PaletteConfigError);
	assert.throws(() => generatePalette({ dir: 0, lBg: 0.18, cNeutral: 0.012, accentHue: 0 }), PaletteConfigError, "dir обязан быть -1|1");
});

test("generatePalette: возвращает полный набор токенов из CONTRACTS.md", () => {
	const tokens = generatePalette({ dir: 1, lBg: 0.18, cNeutral: 0.012, accentHue: 0 });
	const expectedKeys = [
		"--bg", "--surface", "--surface-raised", "--border", "--muted", "--fg",
		"--accent", "--accent-contrast", "--accent-ink", "--accent-2", "--accent-2-hue", "--accent-2-contrast",
		"--border-strong", "--focus", "--sofa-hi", "--sofa-base", "--sofa-lo", "--sofa-fg", "--glow-halo", "--glow-beam",
		"--bad", "--bad-contrast", "--bad-surface", "--bad-edge",
		"--warn", "--warn-contrast", "--warn-ink", "--warn-surface", "--warn-edge",
		"--good", "--good-surface", "--good-edge",
		"--info", "--info-contrast", "--info-surface", "--info-edge",
	];
	for (const key of expectedKeys) assert.ok(key in tokens, `отсутствует токен ${key}`);
});

test("И1 — контраст и гамма для ВСЕХ допустимых конфигураций сетки (исполняемое доказательство)", () => {
	let checked = 0;
	const failures = [];

	for (const config of configs()) {
		checked++;
		const tokens = generatePalette(config);
		const parsed = {};
		for (const [name, value] of Object.entries(tokens)) {
			if (name.endsWith("-hue")) continue; // не цвет, число (--accent-2-hue)
			if (name.startsWith("--glow-")) continue; // с прозрачностью: oklch(L C H / a), не плашка
			parsed[name] = parseOklch(value);
		}

		const bg = parsed["--bg"];
		const raised = parsed["--surface-raised"];
		const checks = [
			["fg/bg >= 4.5", oklchContrastRatio(parsed["--fg"], bg), 4.5],
			// --muted — вторичный текст (подписи, подсказки), не декор: 4.5, как у основного.
			["muted/bg >= 4.5", oklchContrastRatio(parsed["--muted"], bg), 4.5],
			["muted/surface-raised >= 4.5", oklchContrastRatio(parsed["--muted"], raised), 4.5],
			["muted/surface >= 4.5", oklchContrastRatio(parsed["--muted"], parsed["--surface"]), 4.5],
			// Нетекстовые элементы — 3:1 (WCAG 1.4.11): граница поля, кольцо фокуса, янтарный значок.
			["border-strong/bg >= 3.0 (граница поля)", oklchContrastRatio(parsed["--border-strong"], bg), 3.0],
			["border-strong/surface-raised >= 3.0", oklchContrastRatio(parsed["--border-strong"], raised), 3.0],
			["focus/bg >= 3.0 (кольцо фокуса)", oklchContrastRatio(parsed["--focus"], bg), 3.0],
			["focus/surface-raised >= 3.0", oklchContrastRatio(parsed["--focus"], raised), 3.0],
			["warn/bg >= 3.0 (значок предупреждения)", oklchContrastRatio(parsed["--warn"], bg), 3.0],
			["accent-2-contrast/accent-2 >= 4.5", oklchContrastRatio(parsed["--accent-2-contrast"], parsed["--accent-2"]), 4.5],
			["sofa-fg/sofa-base >= 4.5", oklchContrastRatio(parsed["--sofa-fg"], parsed["--sofa-base"]), 4.5],
			["accent-contrast/accent >= 4.5", oklchContrastRatio(parsed["--accent-contrast"], parsed["--accent"]), 4.5],
			// accent/bg >= 3.0 — этап 70-довесок: --accent используется как ЦВЕТ
			// ТЕКСТА крупных заголовков (.app-layout .header-actions h1,
			// custom.css), не только как фон кнопки (там за контраст отвечает
			// accent-contrast/accent выше). Порог 3.0 — WCAG для КРУПНОГО текста
			// (h1, --step-5), не 4.5 (обычный текст) — это было бы неверным
			// порогом для этого случая использования.
			["accent/bg >= 3.0 (крупный текст)", oklchContrastRatio(parsed["--accent"], bg), 3.0],
			["bad/bg >= 4.5", oklchContrastRatio(parsed["--bad"], bg), 4.5],
			["good/bg >= 4.5", oklchContrastRatio(parsed["--good"], bg), 4.5],
			["info/bg >= 4.5", oklchContrastRatio(parsed["--info"], bg), 4.5],
			// --warn — заливка кнопки, а не текст; янтарь-текст — --warn-ink.
			["warn-ink/bg >= 4.5", oklchContrastRatio(parsed["--warn-ink"], bg), 4.5],
			// Кнопки (задание на кнопки): текст каждой роли на её фоне.
			["fg/surface-raised >= 4.5 (вторичная)", oklchContrastRatio(parsed["--fg"], raised), 4.5],
			["accent-ink/bg >= 4.5 (тихая)", oklchContrastRatio(parsed["--accent-ink"], bg), 4.5],
			["accent-ink/surface-raised >= 4.5", oklchContrastRatio(parsed["--accent-ink"], raised), 4.5],
			["bad/surface-raised >= 4.5 (опасная)", oklchContrastRatio(parsed["--bad"], raised), 4.5],
			["bad-contrast/bad >= 4.5 (опасная сплошная)", oklchContrastRatio(parsed["--bad-contrast"], parsed["--bad"]), 4.5],
			["warn-contrast/warn >= 4.5", oklchContrastRatio(parsed["--warn-contrast"], parsed["--warn"]), 4.5],
			["info-contrast/info >= 4.5", oklchContrastRatio(parsed["--info-contrast"], parsed["--info"]), 4.5],
			["warn-ink/warn-surface >= 4.5 (плашка)", oklchContrastRatio(parsed["--warn-ink"], parsed["--warn-surface"]), 4.5],
			["bad/bad-surface >= 4.5 (плашка)", oklchContrastRatio(parsed["--bad"], parsed["--bad-surface"]), 4.5],
			["info/info-surface >= 4.5 (плашка)", oklchContrastRatio(parsed["--info"], parsed["--info-surface"]), 4.5],
		];

		for (const [label, actual, threshold] of checks) {
			if (actual < threshold) failures.push({ config, label, actual, threshold });
		}

		for (const [name, [l, c, h]] of Object.entries(parsed)) {
			if (!isInSrgbGamut(l, c, h)) failures.push({ config, label: `${name} вне гаммы sRGB`, value: tokens[name] });
		}
	}

	assert.ok(checked > 100, `сетка слишком мала (${checked} комбинаций) — тест не перебор, а иллюзия перебора`);
	if (failures.length > 0) {
		const preview = failures.slice(0, 5).map((f) => JSON.stringify(f)).join("\n");
		assert.fail(`${failures.length} нарушений И1 из ${checked} конфигураций, первые 5:\n${preview}`);
	}
});

// Светлая тема «Сливочный» (2026-10-25): страница почти белая, карточки и поля белые, подтон —
// еле заметный. Раньше chroma нейтралей светлой темы была равна слайдеру cNeutral (до 0.035)
// и страница читалась жёлтой «газетой».
test("светлая тема: нейтрали почти бесцветные при любом оттенке и максимальном cNeutral", () => {
	for (let accentHue = 0; accentHue < 360; accentHue += 15) {
		const p = generatePalette({ dir: -1, lBg: 0.98, cNeutral: 0.035, accentHue });
		const bg = parseOklch(p["--bg"]);
		const surface = parseOklch(p["--surface"]);
		const raised = parseOklch(p["--surface-raised"]);
		const border = parseOklch(p["--border"]);
		assert.ok(bg[1] <= 0.012, `--bg chroma ${bg[1]} (hue ${accentHue})`);
		assert.equal(surface[0], 1, "карточка — чистый белый");
		assert.equal(surface[1], 0);
		assert.ok(raised[0] < bg[0] && raised[1] <= 0.016, `--surface-raised ${p["--surface-raised"]}`);
		assert.ok(border[1] <= 0.025, `--border chroma ${border[1]}`);
		assert.equal(p["--field"], p["--surface"], "поле ввода светлой темы — как карточка (белое)");
		for (const tone of ["good", "warn", "bad", "info"]) {
			assert.ok(parseOklch(p[`--${tone}-surface`])[1] <= 0.03, `--${tone}-surface слишком цветная`);
			assert.ok(parseOklch(p[`--${tone}-surface`])[0] >= 0.94);
		}
	}
});

test("тёмная тема: --field — цвет страницы (как прежние поля на --bg)", () => {
	for (const accentHue of [0, 52, 200, 300]) {
		const p = generatePalette({ dir: 1, lBg: 0.17, cNeutral: 0.03, accentHue });
		assert.equal(p["--field"], p["--bg"]);
	}
});
