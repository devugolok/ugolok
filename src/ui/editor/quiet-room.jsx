import { useMemo } from "preact/hooks";
import { t, tPlural, currentLocale } from "../signals/i18n.js";
import { headingOutline, activeHeadingIndex, jumpToHeading } from "./focus.js";
import { prefersReducedMotion } from "../hooks/use-media-query.js";
import IconCornersIn from "../icons/corners-in.jsx";

// «Тихая комната» — форма записи во весь экран на планшете и компьютере (на телефоне —
// прежний полноэкранный режим). Цвета — токены приложения: светлая тема светлая, тёмная тёмная.
// С ROOM_QUERY: комната, кнопки форматирования — плавающей полосой внизу.
// С ROOM_WIDE_QUERY: кнопки — колонкой слева, справа — «Карта текста».
export const ROOM_QUERY = "(min-width: 48em)";
export const ROOM_WIDE_QUERY = "(min-width: 64em)";

// Режим «фокус на абзаце» помнится между открытиями формы (выключил — не включаем снова).
const FOCUS_PREF_KEY = "ugolok.editor.focusParagraph";
export function readFocusPref() {
	try {
		return globalThis.localStorage?.getItem(FOCUS_PREF_KEY) !== "off";
	} catch {
		return true;
	}
}
export function writeFocusPref(on) {
	try {
		globalThis.localStorage?.setItem(FOCUS_PREF_KEY, on ? "on" : "off");
	} catch {
		// приватный режим без хранилища — просто не запоминаем
	}
}

// Кольцо заполненности: fill — 0..1+ (худший из пределов: знаки или размер события).
function FillRing({ fill }) {
	const percent = Math.floor(fill * 100);
	const variant = fill > 1 ? " quiet-room__ring--over" : fill >= 0.8 ? " quiet-room__ring--warn" : "";
	return (
		<span
			class={"quiet-room__ring" + variant}
			role="meter"
			aria-label={t("postEditor.room.fillAria")}
			aria-valuemin="0"
			aria-valuemax="100"
			aria-valuenow={String(Math.min(percent, 100))}
			aria-valuetext={new Intl.NumberFormat(currentLocale.value, { style: "percent" }).format(percent / 100)}
			title={t("postEditor.room.fillAria")}
			style={{ "--_fill": String(Math.min(fill, 1)) }}
		>
			<span class="quiet-room__ring-value" aria-hidden="true">
				{percent}
			</span>
		</span>
	);
}

// Верхняя полоса комнаты: что пишем · слова · кольцо предела · «Выйти Esc».
export function QuietRoomBar({ heading, words, fill, onExit }) {
	return (
		<div class="quiet-room__bar">
			<span class="quiet-room__heading">{heading}</span>
			<span class="quiet-room__words" aria-live="off">
				{tPlural("postEditor.room.words", words)}
			</span>
			<FillRing fill={fill} />
			<button type="button" class="quiet-room__exit" onClick={onExit} aria-label={t("postEditor.room.exitAria")} aria-keyshortcuts="Escape">
				<IconCornersIn />
				<span>{t("postEditor.room.exit")}</span>
				<kbd class="quiet-room__kbd">Esc</kbd>
			</button>
		</div>
	);
}

const OUTLINE_ITEM_CLASS = {
	1: "text-outline__item",
	2: "text-outline__item text-outline__item--l2",
	3: "text-outline__item text-outline__item--l3",
};

// «Карта текста»: заголовки поста; нажатие — курсор и прокрутка к разделу.
// state — чтобы карта перерисовывалась на каждую транзакцию (как панель, см. editor.jsx).
export function TextOutline({ view, state }) {
	const outline = useMemo(() => headingOutline(state.doc), [state.doc]);
	const active = activeHeadingIndex(outline, state.selection.from);
	const title = t("postEditor.room.outlineTitle");
	return (
		<nav class="text-outline" aria-label={title}>
			<h2 class="text-outline__title">{title}</h2>
			{outline.length === 0 ? (
				<p class="text-outline__empty">{t("postEditor.room.outlineEmpty")}</p>
			) : (
				<ol class="text-outline__list">
					{outline.map((h, i) => (
						<li key={h.pos}>
							<button
								type="button"
								class={OUTLINE_ITEM_CLASS[h.level] ?? OUTLINE_ITEM_CLASS[3]}
								aria-current={i === active ? "location" : undefined}
								onClick={() => jumpToHeading(view, h.pos, { smooth: !prefersReducedMotion() })}
							>
								{h.text}
							</button>
						</li>
					))}
				</ol>
			)}
		</nav>
	);
}
