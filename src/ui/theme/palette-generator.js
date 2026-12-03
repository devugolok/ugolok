export class PaletteConfigError extends Error {}

// Запретных зон для акцента больше нет: акцент можно выбрать любой, а служебные
// тона сами отходят от него (serviceHue ниже). Раньше было наоборот — ±20° вокруг
// каждого служебного тона запрещались акценту; с новыми оттенками (клюква 15,
// янтарь 70, сумерки 265) такие зоны съели бы 7 из 16 готовых акцентов настроек
// (янтарь, песок, синий, индиго, фиолетовый, чернила, розовый).

function clamp(value, min, max) {
	return Math.min(max, Math.max(min, value));
}

// Исходная версия (множитель от расстояния L до "безопасной середины") оказалась
// НЕ ДОСТАТОЧНО агрессивной у самого края L->1: реальная максимально безопасная
// chroma в sRGB-гамме падает почти до нуля при L~0.99, а линейный множитель с
// наклоном 2.4 такое не ловит (найдено этим же тестом — --bg клиппился на синих
// hue при lBg~0.95, cNeutral=0.035). Заменено на прямой потолок по chroma,
// пропорциональный расстоянию до края (0/1).
// Верхний коэффициент 0.40 у L=1 — запас от найденных расчётом 0.44 (по всем hue,
// шаг 2°, tests/oklch-contrast.js).
// Нижний порог/коэффициент прошли ДВЕ итерации:
//  - сначала подняты с (0.35, 0.16) до (0.5, 0.19), т.к. --warn-edge/--info-edge
//    (chroma 0.09) клиппились уже при L=0.37, хотя старый порог считал L>0.35
//    "безопасной серединой";
//  - но 0.19 был откалиброван только по 4 ФИКСИРОВАННЫМ hue служебных тонов
//    (25/85/145/235) — а gamutClamp используется и для accentHue (крутится по
//    ВСЕМ 360°), где худший случай — не эти 4 hue, а зона ~185-200 (голубо-зелёный),
//    которой в фиксированных тонах просто нет. Это тут же сломало --fg (accentHue
//    195, lBg 0.93, cNeutral 0.035 — L=0.21 после проекции fg на светлую тему).
// Итог: коэффициент рассчитан ПЕРЕБОРОМ по объединению — все accentHue с шагом 5°
// (кроме запретных зон) ПЛЮС точные 25/85/145/235 (которые accentHue исключает,
// но которые напрямую использует hue служебных тонов) — минимальное отношение
// safe-chroma/L по всей этой сетке (L от 0.02 до 0.6, шаг 0.005) оказалось 0.15
// (у L=0.02, hue≈190); порог, где safe-chroma для худшего hue впервые достигает
// 0.09 (макс. запрошенной chroma, --*-edge) — L≈0.535. Взяты 0.145 (запас от 0.15)
// и порог 0.55 (запас от 0.535).
function gamutClamp(chroma, l) {
	const highCap = l > 0.85 ? 0.4 * (1 - l) : Infinity;
	const lowCap = l < 0.55 ? 0.145 * l : Infinity;
	return Math.min(chroma, highCap, lowCap);
}

// Максимальная хрома, при которой oklch(l c h) ещё внутри гаммы sRGB, — бинарный
// поиск по тем же опубликованным матрицам CSS Color 4, что и tests/oklch-contrast.js
// (там они нужны для проверки, здесь — чтобы не выходить за гамму по построению).
function inSrgbGamut(l, c, hDeg) {
	const hRad = (hDeg * Math.PI) / 180;
	const a = c * Math.cos(hRad);
	const b = c * Math.sin(hRad);
	const l3 = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m3 = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s3 = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const r = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
	const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
	const bl = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3;
	return [r, g, bl].every((ch) => ch >= 0 && ch <= 1);
}

// Контраст WCAG между двумя oklch-цветами [l, c, h] — те же матрицы, что выше и в
// tests/oklch-contrast.js. Нужен генератору, чтобы выбирать светлоту и цвет текста
// по расчёту, а не константой: светлота фона (lBg) у пользователя своя.
function luminance([l, c, hDeg]) {
	const hRad = (hDeg * Math.PI) / 180;
	const a = c * Math.cos(hRad);
	const b = c * Math.sin(hRad);
	const l3 = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m3 = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s3 = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const r = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
	const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
	const bl = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;
	return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

export function contrast(x, y) {
	const a = luminance(x);
	const b = luminance(y);
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function maxGamutChroma(l, hDeg, ceiling) {
	if (inSrgbGamut(l, ceiling, hDeg)) return ceiling;
	let lo = 0;
	let hi = ceiling;
	for (let i = 0; i < 12; i++) {
		const mid = (lo + hi) / 2;
		if (inSrgbGamut(l, mid, hDeg)) lo = mid;
		else hi = mid;
	}
	return lo;
}

// Насыщенность акцента. 0.085 — безопасный минимум на всём круге (см. комментарий
// у cAccent ниже), но на тёплом краю (терракота/кирпич, hue ≈ 40–70 и 340–5) гамма
// sRGB позволяет заметно больше, и с 0.085 «терракота» читалась коричневой.
// Колокол вокруг hue 45: в центре до 0.14, к краю окна (±40°) сходит к 0.085;
// потолок — 92% реальной границы гаммы для этой пары (L, hue), с запасом.
const WARM_ACCENT_HUE = 45;
const WARM_ACCENT_HALF_WIDTH = 40;
const WARM_ACCENT_PEAK_CHROMA = 0.14;

function warmWeight(hue) {
	const diff = Math.abs(((hue - WARM_ACCENT_HUE + 540) % 360) - 180);
	if (diff >= WARM_ACCENT_HALF_WIDTH) return 0;
	return 0.5 * (1 + Math.cos((Math.PI * diff) / WARM_ACCENT_HALF_WIDTH));
}

// Нейтрали (фон, поверхности, границы, текст) у терракоты сдвигаются к тёплому
// кремовому (hue ≈ +25°): на самом hue кирпича они читались розоватыми, а макеты
// рисуют кремовый/песочный фон. Вне тёплого окна сдвиг нулевой — нейтрали по-прежнему
// делят hue с акцентом, как задумано этапом 70.
export const WARM_NEUTRAL_SHIFT = 25;
export function neutralHue(accentHue) {
	return (accentHue + WARM_NEUTRAL_SHIFT * warmWeight(accentHue)) % 360;
}

// Общий уровень насыщенности акцента вне тёплого окна: 0.085 было запасом «на всех hue
// сразу», но для большинства оттенков гамма sRGB даёт больше — с 0.085 выбранные цвета
// выглядели блёклыми. Потолок по-прежнему — 92% реальной границы гаммы для пары (L, hue).
const GENERAL_ACCENT_CHROMA = 0.115;

function accentChroma(l, hue, base) {
	const weight = warmWeight(hue);
	const warmTarget = base + (WARM_ACCENT_PEAK_CHROMA - base) * weight;
	const target = Math.max(warmTarget, GENERAL_ACCENT_CHROMA);
	const safe = maxGamutChroma(l, hue, target) * 0.92;
	return Math.max(base, Math.min(target, safe));
}

function formatOklch(l, c, h, alpha) {
	const a = alpha === undefined ? "" : ` / ${alpha}`;
	return `oklch(${l.toFixed(4)} ${c.toFixed(4)} ${h.toFixed(2)}${a})`;
}

function validateConfig(config) {
	if (config.dir !== 1 && config.dir !== -1) throw new PaletteConfigError("dir должен быть -1 или 1");
	const lBgMin = config.dir === 1 ? 0.12 : 0.93;
	const lBgMax = config.dir === 1 ? 0.24 : 0.995;
	if (config.lBg < lBgMin || config.lBg > lBgMax) throw new PaletteConfigError(`lBg вне диапазона [${lBgMin}, ${lBgMax}]`);
	if (config.cNeutral < 0 || config.cNeutral > 0.035) throw new PaletteConfigError("cNeutral вне диапазона [0, 0.035]");
	if (config.accentHue < 0 || config.accentHue >= 360) throw new PaletteConfigError("accentHue вне диапазона [0, 360)");
}

const ROLE_DELTAS = { surface: 0.04, surfaceRaised: 0.085, border: 0.16, muted: 0.45, fg: 0.72 };

// Светлая тема «Сливочный» (L1, 2026-10-25): страница почти белая с едва тёплым подтоном,
// карточки и поля — белые, рамки — тёплый волосок. Раньше нейтрали светлой темы шли
// «фон минус дельта» с той же chroma, что слайдер cNeutral (0.03–0.044), и вся страница
// читалась жёлтой, как старая газета. Теперь у светлой темы своя схема: светлота ролей
// задаётся смещением от lBg (поверхность СВЕТЛЕЕ фона — белая, приподнятая чуть темнее),
// а chroma — долей от cNeutral. Тёмная тема считается как раньше (ROLE_DELTAS).
const LIGHT_ROLE_OFFSET = { surface: 0.02, surfaceRaised: -0.01, border: -0.082 };
const LIGHT_ROLE_CHROMA = { bg: 0.25, surface: 0, surfaceRaised: 0.35, border: 0.55, strong: 1.1, text: 1.07 };
const LIGHT_TONE_SURFACE = { offset: -0.017, chroma: 0.022 };
const LIGHT_TONE_EDGE = { offset: -0.12, chroma: 0.065 };

// Служебные тона. Оттенок — это смысл (клюква — необратимо и ошибка, янтарь —
// внимание, зелёный — готово, сумерки — сведения), поэтому он НЕ следует за
// акцентом. Стартовые l/c — с доски «Кнопки 2» (задание на кнопки); дальше
// fitTone сдвигает светлоту от фона, пока не пройдут все контрасты для ЭТОГО
// фона, а хрома прижимается к реальной границе гаммы sRGB для пары (L, hue).
// Прежняя версия брала gamutClamp, который на L 0.5 срезал хрому до 0.07 на
// любом hue, — отсюда блёклый «кирпичный» --bad в светлой теме.
//   range — пределы, в которых оттенок ещё читается своим цветом (serviceHue
//           не уводит за них);
//   fill  — тон служит заливкой кнопки (danger-solid / warn / info): нужен
//           *-contrast, читаемый на нём;
//   text  — тон сам служит цветом текста на фоне и на --surface-raised.
// У янтаря эти роли расходятся: яркая заливка под тёмным текстом не читается
// как текст на светлом фоне. Поэтому у него отдельный --warn-ink — янтарь для
// текста (тёмный в светлой теме, тот же яркий в тёмной).
const SERVICE_TONES = {
	bad: { h: 15, range: [-20, 35], c: 0.15, lLight: 0.5, lDark: 0.68, fill: true, text: true },
	warn: { h: 70, range: [55, 95], c: 0.15, lLight: 0.74, lDark: 0.78, fill: true, text: false, icon: true },
	good: { h: 145, range: [125, 165], c: 0.11, lLight: 0.48, lDark: 0.65, fill: false, text: true },
	info: { h: 265, range: [225, 290], c: 0.12, lLight: 0.48, lDark: 0.68, fill: true, text: true },
};

// Ближе этого служебный тон к акценту не подходит: иначе при акценте рядом с
// клюквой «Удалить» сливается с главной кнопкой. Дефолтный акцент 45 стоит
// ровно в 25° от янтаря 70 — их разводит ещё светлота (коричневый L 0.55 против
// янтаря L 0.74).
export const SERVICE_ACCENT_GAP = 25;

// Минимальный контраст, который генератор добивается для текста. 4.6, а не
// 4.5: значения потом округляются до 4 знаков в formatOklch.
const MIN_TEXT_CONTRAST = 4.6;
// Нетекстовые элементы (граница поля, кольцо фокуса, значок статуса): WCAG 1.4.11 — 3:1.
// 3.1, а не 3.0: значения округляются до 4 знаков.
const MIN_UI_CONTRAST = 3.1;

const TEXT_ON_FILL = { white: [1, 0, 0], dark: [0.2, 0, 0] };

function signedHueDiff(a, b) {
	return ((a - b + 540) % 360) - 180;
}

// Оттенок служебного тона при данном акценте: свой, если до акцента не меньше
// SERVICE_ACCENT_GAP; иначе ближайшая к своему оттенку точка на расстоянии
// GAP от акцента внутри range; если обе точки вне range — тот край range,
// что дальше от акцента (у узких диапазонов зазор тогда меньше GAP, но не
// меньше половины ширины диапазона).
export function serviceHue(name, accentHue) {
	const tone = SERVICE_TONES[name];
	if (Math.abs(signedHueDiff(tone.h, accentHue)) >= SERVICE_ACCENT_GAP) return tone.h;
	const [lo, hi] = tone.range;
	const near = (x) => tone.h + signedHueDiff(x, tone.h);
	const candidates = [near(accentHue + SERVICE_ACCENT_GAP), near(accentHue - SERVICE_ACCENT_GAP)]
		.filter((x) => x >= lo && x <= hi)
		.sort((x, y) => Math.abs(x - tone.h) - Math.abs(y - tone.h));
	const h = candidates.length > 0 ? candidates[0] : Math.abs(signedHueDiff(lo, accentHue)) > Math.abs(signedHueDiff(hi, accentHue)) ? lo : hi;
	return (h + 360) % 360;
}

function bestTextOn(color) {
	// Белый, если он проходит (так на доске), иначе тёмный.
	if (contrast(TEXT_ON_FILL.white, color) >= MIN_TEXT_CONTRAST) return TEXT_ON_FILL.white;
	return TEXT_ON_FILL.dark;
}

// Светлота от стартовой l шагами ОТ фона (dir), пока ok(color) не станет true.
// От фона — потому что и контраст с фоном, и контраст текста на заливке
// (белого в светлой теме, тёмного в тёмной) при этом только растут.
function fitLightness(lStart, chroma, hue, dir, ok) {
	let color;
	for (let l = lStart; l >= 0.05 && l <= 0.95; l += dir * 0.005) {
		color = [l, maxGamutChroma(l, hue, chroma) * 0.95, hue];
		if (ok(color)) return color;
	}
	return color;
}

export function generatePalette(config) {
	validateConfig(config);
	const { dir, lBg, cNeutral, accentHue } = config;
	const tokens = {};

	// gamutClamp обязателен и тут: у самой светлой границы lBg (0.995/0.93 см.
	// validateConfig) даже нейтральная cNeutral=0.035 реально клиппится в
	// sRGB на части hue-круга (найдено этим же тестом).
	const nHue = neutralHue(accentHue);
	const isLight = dir === -1;
	// светлота и chroma роли: у светлой темы — своя схема (см. LIGHT_ROLE_*), у тёмной — прежняя
	const roleL = (role) => clamp(isLight ? lBg + LIGHT_ROLE_OFFSET[role] : lBg + dir * ROLE_DELTAS[role], 0, 1);
	const roleChroma = (role) => (isLight ? cNeutral * LIGHT_ROLE_CHROMA[role] : cNeutral);
	const neutralChroma = isLight ? cNeutral * LIGHT_ROLE_CHROMA.strong : cNeutral;
	tokens["--bg"] = formatOklch(lBg, gamutClamp(roleChroma("bg"), lBg), nHue);

	for (const role of ["surface", "surfaceRaised", "border"]) {
		const l = roleL(role);
		const cssName = "--" + role.replace(/([A-Z])/g, "-$1").toLowerCase();
		tokens[cssName] = formatOklch(l, gamutClamp(roleChroma(role), l), nHue);
	}

	const fgL = clamp(lBg + dir * ROLE_DELTAS.fg, 0, 1);
	const fgChroma = isLight ? cNeutral * LIGHT_ROLE_CHROMA.text : Math.min(cNeutral * 1.6, 0.05);
	tokens["--fg"] = formatOklch(fgL, gamutClamp(fgChroma, fgL), nHue);

	// --muted — вторичный текст (подписи, подсказки): раньше светлота шла по
	// константе (дельта 0.45 от фона) и на светлой теме у части конфигураций
	// выходила 4.46 — ниже порога. Теперь, как у акцента, подбирается по расчёту:
	// от фона до MIN_TEXT_CONTRAST на --bg, --surface и --surface-raised сразу.
	const neutralAt = (l, c = cNeutral) => [l, gamutClamp(c, l), nHue];
	const surfaceNeutral = neutralAt(roleL("surface"), roleChroma("surface"));
	const raisedNeutral = neutralAt(roleL("surfaceRaised"), roleChroma("surfaceRaised"));
	const bgNeutral = neutralAt(lBg, roleChroma("bg"));
	const neutralBgs = [bgNeutral, surfaceNeutral, raisedNeutral];
	const mutedColor = fitLightness(clamp(lBg + dir * 0.3, 0, 1), neutralChroma, nHue, dir, (c) => neutralBgs.every((bg) => contrast(c, bg) >= MIN_TEXT_CONTRAST));
	tokens["--muted"] = formatOklch(...mutedColor);
	// --border-strong — граница поля ввода и других элементов управления: WCAG 1.4.11
	// просит 3:1 к соседнему фону. Обычная --border (декоративная линия) этого не
	// даёт и не должна.
	const strongColor = fitLightness(clamp(lBg + dir * 0.34, 0, 1), neutralChroma, nHue, dir, (c) => neutralBgs.every((bg) => contrast(c, bg) >= MIN_UI_CONTRAST));
	tokens["--border-strong"] = formatOklch(...strongColor);
	// --focus — кольцо фокуса: холодный тон (контраст к тёплой палитре), 3:1 на всех
	// поверхностях. Не следует за акцентом: фокус обязан быть виден и на акцентной кнопке.
	const focusHue = dir === 1 ? 210 : 235;
	tokens["--focus"] = formatOklch(...fitLightness(dir === 1 ? 0.7 : 0.5, 0.1, focusHue, dir, (c) => neutralBgs.every((bg) => contrast(c, bg) >= MIN_UI_CONTRAST)));

	const accentL = dir === 1 ? 0.74 : 0.55;
	// 0.085, не 0.14: --accent/--accent-2 обязаны оставаться в гамме sRGB на ЛЮБОМ
	// hue (пользователь крутит accentHue по всему кругу) — gamutClamp(l) без учёта
	// hue не ловит "жёлтую"/"голубую" зоны, где даже 0.14 клиппится при L≈0.55/0.74
	// (найдено этим же тестом). 0.085 — верифицированный расчётом (tests/
	// oklch-contrast.js) минимум, безопасный на ВСЕХ hue при обеих L (0.55/0.74) —
	// цена: акцент не такой яркий, каким мог бы быть на red/magenta, где гамма
	// позволяет больше. По-hue таблица максимальной безопасной хромы — задел на
	// будущее (DESIGN.md, этап 70), не блокирует эту версию.
	const cAccent = 0.085;
	tokens["--accent"] = formatOklch(accentL, gamutClamp(accentChroma(accentL, accentHue, cAccent), accentL), accentHue);
	// Раньше --accent-contrast был захардкожен в белый (0.99) — ломался на тёмной
	// теме, где accentL=0.74 (светлый акцент на тёмном фоне): белый текст поверх
	// светлого акцента даёт контраст ~2.3, а не 4.5 (найдено этим же тестом на
	// ВСЕХ hue сразу — не hue-специфично, это чисто L/L контраст). Тёмный текст
	// (L=0.1) на accentL=0.74 даёт запас ×8.5; белый (L=1.0) на accentL=0.55 даёт
	// запас ×4.6 (проверено полным перебором hue, tests/oklch-contrast.js) — 0.99
	// давал только 4.51, слишком тонкий запас для всей сетки. Поэтому именно 1.0,
	// не 0.99.
	const accentContrastL = dir === 1 ? 0.1 : 1.0;
	tokens["--accent-contrast"] = formatOklch(accentContrastL, 0, 0);

	const bgColor = bgNeutral;
	const raisedColor = raisedNeutral;

	// --accent-ink — акцент как цвет текста: тихие кнопки, нажатые кнопки
	// (фон — акцент 14% на --bg), ссылки-действия. Сам --accent для текста
	// проходит только 3:1 (крупный текст), поэтому ink — тот же оттенок,
	// отодвинутый от фона до 4.5 и на --bg, и на нажатом фоне, и на
	// --surface-raised (вторичная кнопка).
	const [accL, accC] = [accentL, accentChroma(accentL, accentHue, cAccent)];
	const pressedColor = [0.14 * accL + 0.86 * lBg, 0.14 * accC + 0.86 * bgColor[1], nHue];
	const ink = fitLightness(accentL, accC, accentHue, dir, (c) => [bgColor, pressedColor, raisedColor].every((bg) => contrast(c, bg) >= MIN_TEXT_CONTRAST));
	tokens["--accent-ink"] = formatOklch(...ink);

	const accent2Hue = (accentHue + 150) % 360;
	tokens["--accent-2-hue"] = String(accent2Hue);
	const accent2L = clamp(accentL - 0.02, 0, 1);
	tokens["--accent-2"] = formatOklch(accent2L, gamutClamp(cAccent * 0.9, accent2L), accent2Hue);
	// Текст на заливке --accent-2: белый только пока она тёмная (светлая тема); на светлой
	// заливке тёмной темы белый давал ~2.3:1.
	tokens["--accent-2-contrast"] = formatOklch(dir === 1 ? 0.16 : 1, 0, 0);

	// «Диван» и «свет из угла» стартового экрана (--sofa-*, --glow-*): считаются от
	// акцента, чтобы смена цвета в настройках перекрашивала и их. Хрома — не выше
	// реальной границы гаммы для пары (L, hue).
	const warmGamut = (l, c, h) => Math.min(c, maxGamutChroma(l, h, c) * 0.95);
	const sofa = (l, c, hueShift) => {
		const h = (accentHue + hueShift + 360) % 360;
		return formatOklch(l, warmGamut(l, c, h), h);
	};
	tokens["--sofa-hi"] = dir === 1 ? sofa(0.545, 0.125, 6) : sofa(0.565, 0.125, 4);
	tokens["--sofa-base"] = dir === 1 ? sofa(0.42, 0.09, -4) : sofa(0.47, 0.098, -2);
	tokens["--sofa-lo"] = dir === 1 ? sofa(0.33, 0.07, -10) : sofa(0.37, 0.075, -6);
	tokens["--sofa-fg"] = dir === 1 ? formatOklch(0.975, 0.02, 85) : formatOklch(0.985, 0.011, 75);
	const glow = (l, c, hueShift, alpha) => {
		const h = (accentHue + hueShift + 360) % 360;
		return formatOklch(l, warmGamut(l, c, h), h, alpha);
	};
	tokens["--glow-halo"] = dir === 1 ? glow(0.5, 0.116, 8, 0.5) : glow(0.9, 0.06, 20, 0.6);
	tokens["--glow-beam"] = dir === 1 ? glow(0.62, 0.134, 18, 0.34) : glow(0.86, 0.1, 15, 0.62);

	for (const [name, tone] of Object.entries(SERVICE_TONES)) {
		const hue = serviceHue(name, accentHue);
		const surfaceL = isLight ? clamp(lBg + LIGHT_TONE_SURFACE.offset, 0, 1) : clamp(lBg + dir * ROLE_DELTAS.surface, 0, 1);
		const surfaceC = isLight ? LIGHT_TONE_SURFACE.chroma : 0.04;
		const surfaceColor = [surfaceL, Math.min(gamutClamp(surfaceC, surfaceL), maxGamutChroma(surfaceL, hue, surfaceC) * 0.95), hue];
		const textOk = (c) => [bgColor, raisedColor, surfaceColor].every((bg) => contrast(c, bg) >= MIN_TEXT_CONTRAST);
		const fillOk = (c) => contrast(bestTextOn(c), c) >= MIN_TEXT_CONTRAST;
		// Значок статуса (янтарное предупреждение) — нетекстовый элемент: 3:1 на фоне и карточках.
		const iconOk = (c) => [bgColor, raisedColor, surfaceColor].every((bg) => contrast(c, bg) >= MIN_UI_CONTRAST);
		const toneColor = fitLightness(dir === 1 ? tone.lDark : tone.lLight, tone.c, hue, dir, (c) => (!tone.text || textOk(c)) && (!tone.fill || fillOk(c)) && (!tone.icon || iconOk(c)));
		tokens["--" + name] = formatOklch(...toneColor);
		if (tone.fill) {
			const [l, c, h] = bestTextOn(toneColor);
			tokens["--" + name + "-contrast"] = formatOklch(l, c, h);
		}
		if (!tone.text) {
			// Янтарь для текста: в тёмной теме подходит сама яркая заливка, в
			// светлой — тёмный янтарь (fitLightness уводит от светлого фона).
			const inkStart = dir === 1 ? toneColor[0] : 0.52;
			tokens["--" + name + "-ink"] = formatOklch(...fitLightness(inkStart, 0.12, hue, dir, textOk));
		}

		tokens["--" + name + "-surface"] = formatOklch(...surfaceColor);

		const edgeL = isLight ? clamp(lBg + LIGHT_TONE_EDGE.offset, 0, 1) : clamp(lBg + dir * ROLE_DELTAS.border, 0, 1);
		const edgeC = isLight ? LIGHT_TONE_EDGE.chroma : 0.09;
		tokens["--" + name + "-edge"] = formatOklch(edgeL, Math.min(gamutClamp(edgeC, edgeL), maxGamutChroma(edgeL, hue, edgeC) * 0.95), hue);
	}

	// --field — фон полей ввода: в светлой теме белый (как поверхность карточки, поле
	// «светится» на кремовой странице), в тёмной — как и раньше цвет страницы.
	tokens["--field"] = isLight ? tokens["--surface"] : tokens["--bg"];

	return tokens;
}
