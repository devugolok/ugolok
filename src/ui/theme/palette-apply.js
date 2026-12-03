import { generatePalette } from "./palette-generator.js";
import { COFFEE_PALETTE } from "./palette-presets.js";

export const BUILD_LBG_LIGHT = 0.98;
export const BUILD_LBG_DARK = 0.17;
// cNeutral: 0.022 (=старый --chroma-ui) визуально читался как заметный
// цветной оттенок у .card/.surface-raised для холодных hue (indigo/violet) —
// найдено пользователем живьём: нейтрали одновременно унаследовали и hue,
// и chroma одного узла с акцентом, а человеческий глаз воспринимает
// одинаковую числовую chroma у синих/фиолетовых hue как более "цветную",
// чем у тёплых (жёлтых/оранжевых) — тот же хроматический эффект, что уже
// документирован для --accent в этом файле (пришлось понизить cAccent).
// 0.010 — компромисс: заметно ближе к "chroma≈0 для нейтралей" (общая
// рекомендация дизайн-систем), но не плоский серый — лёгкий подтон
// остаётся. Диапазон слайдера (0-0.035, settings.jsx) не сужен — кто хочет
// более насыщенные нейтрали, может выкрутить сам.
// По умолчанию — палитра «Тёплый свет и кофе» (palette-presets.js): готовая таблица
// токенов, не вывод генератора. Любое другое сочетание оттенка и насыщенности считает
// generatePalette (прежний путь, слайдеры и пресеты «Вида» работают как раньше).
export const DEFAULT_CUSTOM_PALETTE = { cNeutral: COFFEE_PALETTE.cNeutral, accentHue: COFFEE_PALETTE.accentHue };

export function isCoffeePalette({ cNeutral, accentHue }) {
	return accentHue === COFFEE_PALETTE.accentHue && cNeutral === COFFEE_PALETTE.cNeutral;
}

export function applyCustomPalette(customPalette) {
	const { cNeutral, accentHue } = customPalette ?? DEFAULT_CUSTOM_PALETTE;
	const coffee = isCoffeePalette({ cNeutral, accentHue });
	const light = coffee ? COFFEE_PALETTE.light : generatePalette({ dir: -1, lBg: BUILD_LBG_LIGHT, cNeutral, accentHue });
	const dark = coffee ? COFFEE_PALETTE.dark : generatePalette({ dir: 1, lBg: BUILD_LBG_DARK, cNeutral, accentHue });
	const root = document.documentElement.style;
	for (const [name, value] of Object.entries(light)) {
		if (name.endsWith("-hue")) {
			root.setProperty(name, value);
			continue;
		}
		root.setProperty(name + "-light", value);
	}
	for (const [name, value] of Object.entries(dark)) {
		if (name.endsWith("-hue")) continue;
		root.setProperty(name + "-dark", value);
	}
	root.setProperty("--accent-hue", String(accentHue));
}
