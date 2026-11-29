// Линтер CSS (src/styles/REGLAMENT.md). Обязательные правила — ошибки:
// их нарушений ноль, новое нарушение валит ci-check. Остальные пока
// предупреждения под храповиком (scripts/css-lint-check.mjs): число
// нарушений не может вырасти выше записанного в css-lint-baseline.json.
export default {
	defaultSeverity: "warning",
	rules: {
		// Цвет только из токенов.
		"color-no-hex": [true, { severity: "error" }],
		"color-named": ["never", { severity: "error" }],
		"function-disallowed-list": [["rgb", "rgba", "hsl", "hsla"], { severity: "error" }],
		// Слои только по шкале --z-*.
		"declaration-property-value-disallowed-list": [{ "z-index": ["/^-?\\d+$/"] }, { severity: "error" }],
		"declaration-no-important": [true, { severity: "error" }],
		// Под храповиком (цель — ноль): компонент — .block, .block__el,
		// .block--mod + одно состояние; не глубже трёх ступеней; один
		// селектор объявлен один раз.
		"selector-max-specificity": "0,2,0",
		"selector-max-compound-selectors": 3,
		"no-duplicate-selectors": true,
	},
};
