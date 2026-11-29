// Витрина кнопок — только dev-сборка (main.jsx: import.meta.env.DEV и
// #/dev/buttons; в прод-бандл не попадает). Все роли × состояния × два
// размера, светлая и тёмная тема рядом, смена акцента и места света,
// контраст текста каждой роли по расчёту генератора. Тексты не через i18n:
// страница служебная, пользователь её не видит.
import { useState } from "preact/hooks";
import { applyCustomPalette, BUILD_LBG_DARK, BUILD_LBG_LIGHT, DEFAULT_CUSTOM_PALETTE } from "../theme/palette-apply.js";
import { generatePalette, contrast, serviceHue } from "../theme/palette-generator.js";
import IconSend from "../icons/send.jsx";
import IconCopy from "../icons/copy.jsx";
import IconMicrophone from "../icons/microphone.jsx";
import IconMinimize from "../icons/minimize.jsx";
import IconCross from "../icons/cross.jsx";
import IconTrash from "../icons/trash.jsx";

const ROLES = [
	["primary", "Начать разговор"],
	["secondary", "Скопировать ссылку"],
	["quiet", "Не сейчас"],
	["danger", "Завершить"],
	["danger-solid", "Да, завершить"],
	["warn", "Попробовать снова"],
	["info", "Говорить отсюда"],
];

const STATES = [
	["обычная", {}],
	["отключена", { disabled: true }],
	["идёт действие", { "aria-busy": "true" }],
];

const HUES = [45, 15, 70, 100, 145, 200, 265, 320];

const parse = (v) => v.match(/[\d.]+/g).map(Number);

function contrastRows(accentHue) {
	const rows = [];
	for (const [theme, dir, lBg] of [["светлая", -1, BUILD_LBG_LIGHT], ["тёмная", 1, BUILD_LBG_DARK]]) {
		const p = generatePalette({ dir, lBg, cNeutral: DEFAULT_CUSTOM_PALETTE.cNeutral, accentHue });
		const c = (a, b) => contrast(parse(p[a]), parse(p[b])).toFixed(2);
		rows.push(
			[theme, "главная", c("--accent-contrast", "--accent")],
			[theme, "вторичная", c("--fg", "--surface-raised")],
			[theme, "тихая", c("--accent-ink", "--bg")],
			[theme, "опасная", c("--bad", "--surface-raised")],
			[theme, "опасная сплошная", c("--bad-contrast", "--bad")],
			[theme, "предупреждение", c("--warn-contrast", "--warn")],
			[theme, "сведения", c("--info-contrast", "--info")],
		);
	}
	return rows;
}

function Board() {
	return (
		<div class="stack" style={{ "--gap": "var(--space-m)" }}>
			{["", "btn--lg"].map((size) => (
				<table key={size} class="dev-showcase__table">
					<caption>{size ? "Крупные (.btn--lg)" : "Обычные"}</caption>
					<tbody>
						{ROLES.map(([role, label]) => (
							<tr key={role}>
								<th scope="row">{role}</th>
								{STATES.map(([state, attrs]) => (
									<td key={state}>
										<button type="button" class={`btn btn--${role} ${size}`} {...attrs}>
											{label}
										</button>
									</td>
								))}
							</tr>
						))}
						<tr>
							<th scope="row">secondary + aria-pressed</th>
							<td>
								<button type="button" class={`btn btn--secondary ${size}`} aria-pressed="true">
									<IconMicrophone aria-hidden="true" />
									Микрофон
								</button>
							</td>
							<td>
								<button type="button" class={`btn btn--secondary ${size}`} aria-pressed="false">
									<IconMicrophone aria-hidden="true" />
									Микрофон
								</button>
							</td>
							<td>
								<button type="button" class={`btn btn--secondary ${size}`}>
									<IconCopy aria-hidden="true" />С иконкой
								</button>
							</td>
						</tr>
					</tbody>
				</table>
			))}

			<div class="row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
				<button type="button" class="icon-btn" aria-label="Свернуть">
					<IconMinimize aria-hidden="true" />
				</button>
				<button type="button" class="icon-btn" aria-label="Закрыть">
					<IconCross aria-hidden="true" />
				</button>
				<button type="button" class="icon-btn" aria-label="Удалить" disabled>
					<IconTrash aria-hidden="true" />
				</button>
				<button type="button" class="icon-btn icon-btn--accent" aria-label="Отправить">
					<IconSend aria-hidden="true" />
				</button>
				<button type="button" class="btn btn--primary btn-block">
					.btn-block
				</button>
			</div>

			<div class="dev-showcase__plaque dev-showcase__plaque--warn stack" style={{ "--gap": "var(--space-2xs)" }}>
				<p>Голос не подключился: соединение с собеседником оборвалось.</p>
				<div class="row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
					<button type="button" class="btn btn--warn">
						Попробовать снова
					</button>
					<button type="button" class="btn btn--quiet">
						Подробнее
					</button>
				</div>
			</div>
			<div class="dev-showcase__plaque dev-showcase__plaque--info stack" style={{ "--gap": "var(--space-2xs)" }}>
				<p>Можно говорить и с этого устройства.</p>
				<div>
					<button type="button" class="btn btn--info">
						Говорить отсюда
					</button>
				</div>
			</div>
			<p class="dev-showcase__plaque dev-showcase__plaque--bad">Ошибка: ссылка устарела. Текст ошибки — var(--bad).</p>
			<p>
				Ссылка в тексте: <a href="#/dev/buttons">--accent-2</a>, фокус — Tab.
			</p>
		</div>
	);
}

export default function ButtonsShowcase() {
	const [hue, setHue] = useState(DEFAULT_CUSTOM_PALETTE.accentHue);
	const [corner, setCorner] = useState(false);

	function pickHue(h) {
		setHue(h);
		applyCustomPalette({ cNeutral: DEFAULT_CUSTOM_PALETTE.cNeutral, accentHue: h });
	}

	return (
		<main class="dev-showcase stack" style={{ "--gap": "var(--space-m)", ...(corner ? { "--btn-light-at": "0% 100%" } : {}) }}>
			<header class="stack" style={{ "--gap": "var(--space-2xs)" }}>
				<h1>Кнопки — витрина</h1>
				<div class="row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
					<span>Акцент:</span>
					{HUES.map((h) => (
						<button key={h} type="button" class="btn btn--secondary" aria-pressed={String(h === hue)} onClick={() => pickHue(h)}>
							{h}
						</button>
					))}
					<input type="range" min="0" max="359" value={hue} onInput={(e) => pickHue(Number(e.currentTarget.value))} aria-label="Оттенок акцента" style={{ inlineSize: "12rem" }} />
					<button type="button" class="btn btn--secondary" aria-pressed={String(corner)} onClick={() => setCorner(!corner)}>
						Свет из уголка (Г)
					</button>
				</div>
				<p class="dev-showcase__note">
					Служебные оттенки при акценте {hue}: клюква {serviceHue("bad", hue)}, янтарь {serviceHue("warn", hue)}, зелёный {serviceHue("good", hue)}, сумерки {serviceHue("info", hue)}.
				</p>
			</header>
			<div class="dev-showcase__themes">
				<section class="dev-showcase__theme" style={{ colorScheme: "light" }}>
					<h2>Светлая</h2>
					<Board />
				</section>
				<section class="dev-showcase__theme" style={{ colorScheme: "dark" }}>
					<h2>Тёмная</h2>
					<Board />
				</section>
			</div>
			<table class="dev-showcase__table dev-showcase__contrast">
				<caption>Контраст текста на роли (WCAG, порог 4.5)</caption>
				<tbody>
					{contrastRows(hue).map(([theme, role, ratio]) => (
						<tr key={theme + role}>
							<td>{theme}</td>
							<td>{role}</td>
							<td data-low={String(Number(ratio) < 4.5)}>{ratio}</td>
						</tr>
					))}
				</tbody>
			</table>
		</main>
	);
}
