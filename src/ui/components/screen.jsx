import { useId } from "preact/hooks";
import { useFitSteps } from "../hooks/use-fit-steps.js";
import IconNavPrev from "../icons/nav-prev.jsx";
import { place } from "../signals/place.js";
import IconChatBubble from "../icons/chat-bubble.jsx";
import IconActivityLog from "../icons/activity-log.jsx";
import IconPerson from "../icons/person.jsx";
import IconPersonAdd from "../icons/person-add.jsx";
import IconWave from "../icons/wave.jsx";
import IconHash from "../icons/hash.jsx";
import IconFolder from "../icons/folder.jsx";
import IconGear from "../icons/gear.jsx";
import IconLockClosed from "../icons/lock-closed.jsx";
import IconHelpCircle from "../icons/help-circle.jsx";
import IconServer from "../icons/server.jsx";
import { t } from "../signals/i18n.js";

// Иконка заголовка корневого экрана — та же, что у его пункта в главном меню
// (nav-groups.jsx): человек видит одну и ту же картинку в меню и над содержимым.
function titleIconFor(current) {
	switch (current.kind) {
		case "journal":
			return IconActivityLog;
		case "chat":
			return IconChatBubble;
		case "people":
			return current.section === "requests" ? IconPersonAdd : IconPerson;
		case "discovery":
			return IconWave;
		case "channels":
			return IconHash;
		case "storage":
			return IconFolder;
		case "settings":
		case "account":
			return IconGear;
		case "profile":
			return IconPerson;
		case "security":
			return IconLockClosed;
		case "help":
			return IconHelpCircle;
		case "diagnostics":
			return IconServer;
		case "subscriptions":
			return IconHash;
		case "problems":
			return IconHelpCircle;
		default:
			return null;
	}
}

// Общий каркас внутреннего экрана (обсуждён с пользователем) — закреплённая
// шапка (кнопка "назад" + заголовок + действия раздела) и опциональный
// закреплённый подвал вокруг ЕДИНСТВЕННОЙ прокручиваемой зоны.
// .content-area/.content-wrapper (position:relative + position:absolute;inset:0)
// — устойчивый приём для "скроллится ровно то, что осталось от flex-родителя",
// не полагается на капризы flexbox с min-height в разных браузерах.
//
// breadcrumb — необязательный {label, onBack}: кнопка "Назад" перед
// заголовком, показываем только там, где есть реальная вложенность (открытый
// чат/канал), не на плоских экранах. Пользователь: "перед самим заголовком
// сделать большую красивую стрелку 'Назад'" — раньше это была текстовая
// хлебная крошка НАД заголовком, теперь сама кнопка стоит прямо перед <h1>.
// feed — role="feed" (ARIA-паттерн для динамически подгружаемых лент,
// сообщения/посты/комментарии), НЕ выставляется по умолчанию — формы
// (Настройки/Профиль) им не являются.
// CHANNEL-V2 часть B2 — три необязательных слота добавлены: lead (аватар
// перед заголовком), subtitle (роль/подписчики/дата ПОД заголовком, не
// рядом), headerExtra (раскрывающийся блок ПОД строкой заголовка, целиком
// внутри закреплённой шапки — канал §B4). Все три undefined по умолчанию ->
// разметка ровно та же, что была, остальные экраны не задеты.
// CHANNEL-V2 часть E4 — anchored: .anchored (composition-класс minimal.css,
// overflow-anchor:auto) на .content-wrapper для вкладки чата — прокрутка
// держится низа при подгрузке старых сообщений. false по умолчанию — ни на
// что, кроме чата, не влияет.
// Подписанные кнопки шапки сжимаются до иконок, как только из-за них
// заголовок не помещается целиком (use-fit-steps.js) — не по ширине окна:
// подписи и число кнопок у экранов разные.
function titleSqueezed(head) {
	if (!head.querySelector(".screen-head__actions .btn-label")) return false;
	const label = head.querySelector(".screen-head__label");
	return !!label && label.scrollWidth > label.clientWidth + 1;
}

export default function Screen({ breadcrumb, title, titleLink, titleMore, wrapTitle, subtitle, lead, headerExtra, actions, tabs, slices, footer, feed, anchored, children }) {
	const titleId = useId();
	const headRef = useFitSteps(["is-compact"], titleSqueezed);
	// Иконка — только на корневых экранах: у экрана с «назад» или аватаром есть свой опознавательный знак.
	const TitleIcon = breadcrumb || lead ? null : titleIconFor(place.value);
	// Вид шапки — модификаторами (styles/components/screen-head.css).
	const head = ["screen-head", breadcrumb && "screen-head--nested", breadcrumb && !lead && !actions && "screen-head--centered", (tabs || slices) && "screen-head--joined"].filter(Boolean).join(" ");

	return (
		<section class="content-section stack">
			<div class="screen-head-stack">
			{/* Шапка — сетка из именованных зон (back/lead/ident/actions), каждая
			    зона — прямой ребёнок (grid-area не проходит через обёртку). */}
			<header ref={headRef} class={head}>
				{/* Пользователь: не нужна подпись "Назад" — aria-label несёт весь
				    смысл кнопки, видимого текста нет. Иконка — caret-left
				    (Phosphor), было "уголок"/arrow-u-up-left, заменено по
				    прямой просьбе пользователя. */}
				{breadcrumb && (
					<button type="button" class="icon-btn screen-head__back" onClick={breadcrumb.onBack} aria-label={t("screen.backToSectionAria", { label: breadcrumb.label })}>
						<IconNavPrev />
					</button>
				)}
				{lead && <div class="screen-head__lead">{lead}</div>}
				<div class="screen-head__ident">
					<h1 id={titleId} class={`screen-head__title${wrapTitle ? " screen-head__title--wrap" : ""}`}>
							{TitleIcon && <TitleIcon class="icon screen-head__icon" aria-hidden="true" />}
							{titleLink ? (
								<button type="button" class="screen-head__label screen-head__label--link" onClick={titleLink}>
									<span class="screen-head__name">{title}</span>
									{titleMore && <span class="screen-head__more">{titleMore}</span>}
								</button>
							) : (
								<span class="screen-head__label">{title}</span>
							)}
						</h1>
					{subtitle && <div class="screen-head__sub t-hint">{subtitle}</div>}
				</div>
				{actions && (
					<div class="screen-head__actions" role="group" aria-label={t("screen.sectionActionsAria")}>
						{actions}
					</div>
				)}
				{/* headerExtra — раскрывающийся блок ПОД строкой заголовка (канал
				    §B4), обёртка .header-extra живёт ЗДЕСЬ (не в самом
				    ChannelAbout — тот рендерит .stack, общую композиционную
				    обёртку REGLAMENT.md, вешать grid-специфику на неё испортила
				    бы .stack в любом другом месте проекта). grid-column:1/-1
				    (CSS) — под именованными зонами, во всю ширину, в обеих
				    ширинах контейнера без дублирования правила. */}
				{headerExtra && <div class="screen-head__extra">{headerExtra}</div>}
			</header>

			{/* Полоса под шапкой: tabs — вкладки разделов экрана, slices — срезы
			    по типу вложения (у ленты, где срезы нужны вместе с вкладками,
			    они рисуются внутри самой ленты). */}
			{tabs && <div class="screen-strip screen-strip--tabs">{tabs}</div>}
			{slices && <div class="screen-strip">{slices}</div>}
			</div>

			{/* content-area/content-wrapper — REGLAMENT.md §3 п.3: наложение это
			    .layer (display:grid, grid-area:1/1 на единственного ребёнка), не
			    position:absolute;inset:0. .grow даёт min-block-size:0 — ровно то,
			    ради чего раньше обходили флекс position'ом (см. историю правок). */}
			<div class="content-area grow layer" role={feed ? "feed" : undefined} aria-labelledby={titleId}>
				<div class={`content-wrapper scroller box${anchored ? " anchored" : ""}`} style={{ "--pad": "var(--space-m)" }}>{children}</div>
			</div>

			{footer && <footer class="section-footer rigid box" style={{ "--pad": "var(--space-m)" }}>{footer}</footer>}
		</section>
	);
}
