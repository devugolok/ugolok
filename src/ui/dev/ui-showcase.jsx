// Витрина компонентов — только dev-сборка (main.jsx: import.meta.env.DEV и
// #/dev/ui; в прод-бандл не попадает). Каждый компонент из
// styles/components/ во всех вариантах, светлая и тёмная тема рядом.
// Рефакторинг CSS, шаг 5 (PROCESS-DOCS/CSS-AUDIT): переведя компонент,
// добавить его сюда. Тексты не через i18n: страница служебная.
import Avatar from "../components/avatar.jsx";
import IconChatBubble from "../icons/chat-bubble.jsx";
import IconEnvelope from "../icons/envelope-closed.jsx";

const ROLES = [
	["display", "Уголок"],
	["title", "Заголовок блока"],
	["body", "Основной текст: так читается абзац интерфейса."],
	["label", "Подпись поля"],
	["hint", "Пояснение под полем: что будет, если включить."],
	["meta", "12:40 · 3,2 МБ"],
	["overline", "Запись"],
];

const SIZES = ["xs", "s", "m", "l", "xl"];

function Text() {
	return (
		<table class="dev-showcase__table">
			<caption>Текстовые роли (.t-*)</caption>
			<tbody>
				{ROLES.map(([role, sample]) => (
					<tr key={role}>
						<th scope="row">t-{role}</th>
						<td>
							<span class={`t-${role}`}>{sample}</span>
						</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

function Avatars() {
	return (
		<table class="dev-showcase__table">
			<caption>Аватар (.avatar, шкала --avatar-*)</caption>
			<tbody>
				{SIZES.map((size) => (
					<tr key={size}>
						<th scope="row">avatar--{size}</th>
						<td>
							<Avatar name="Борис" size={size} />
						</td>
						<td>
							<Avatar name="ёлка" size={size} />
						</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

const CHIPS = [
	["", "метка"],
	["chip--outline", "#огород"],
	["chip--accent", "владелец"],
	["chip--warn", "до 14 окт"],
	["chip--bad", "просрочено на 2 дня"],
];

const DOTS = ["", "dot--good", "dot--warn", "dot--bad", "dot--muted", "dot--l dot--good", "dot--pulse dot--bad"];

function Marks() {
	return (
		<table class="dev-showcase__table">
			<caption>Метки (.chip, .badge, .dot)</caption>
			<tbody>
				{CHIPS.map(([mod, label]) => (
					<tr key={mod}>
						<th scope="row">chip {mod}</th>
						<td>
							<span class={`chip ${mod}`}>{label}</span>
						</td>
					</tr>
				))}
				<tr>
					<th scope="row">badge</th>
					<td class="row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
						<span class="badge">3</span>
						<span class="badge">27</span>
						<span class="badge">999</span>
					</td>
				</tr>
				{DOTS.map((mod) => (
					<tr key={mod}>
						<th scope="row">dot {mod}</th>
						<td>
							<span class={`dot ${mod}`} />
						</td>
					</tr>
				))}
				<tr>
					<th scope="row">dot--ring на аватаре</th>
					<td>
						<span style={{ position: "relative", display: "inline-block" }}>
							<Avatar name="Вера" size="xl" />
							<span class="dot dot--l dot--ring dot--good" style={{ position: "absolute", insetBlockEnd: 0, insetInlineEnd: 0 }} />
						</span>
					</td>
				</tr>
			</tbody>
		</table>
	);
}

function Switches() {
	return (
		<div class="stack" style={{ "--gap": "var(--space-s)" }}>
			<h3>Вкладки, сегмент, срезы</h3>
			<div class="screen-strip screen-strip--tabs">
				<div class="tabs" role="tablist">
					<button type="button" class="tab" role="tab" aria-selected="true">
						Новое <span class="badge">3</span>
					</button>
					<button type="button" class="tab" role="tab" aria-selected="false">
						История
					</button>
				</div>
			</div>
			<div class="seg" role="group">
				<button type="button" class="seg__opt" aria-pressed="true">
					Как в системе
				</button>
				<button type="button" class="seg__opt" aria-pressed="false">
					Светлая
				</button>
				<button type="button" class="seg__opt" aria-pressed="false">
					Тёмная
				</button>
			</div>
			<div class="row" style={{ "--gap": "var(--space-2xs)" }}>
				<button type="button" class="slice" aria-pressed="true">
					Все <span class="slice__n">12</span>
				</button>
				<button type="button" class="slice" aria-pressed="false">
					Фото <span class="slice__n">7</span>
				</button>
				<button type="button" class="slice" aria-pressed="false">
					Голосовые <span class="slice__n">2</span>
				</button>
			</div>
		</div>
	);
}

function Rows() {
	return (
		<div class="stack" style={{ "--gap": "var(--space-s)" }}>
			<h3>Строки (.list-row, .set-row, .nav-item, .toggle)</h3>
			<ul class="list">
				<li>
					<button type="button" class="list-row">
						<Avatar name="Вера" size="xl" class="list-row__lead" />
						<span class="list-row__main">
							<span class="list-row__title">Вера</span>
							<span class="list-row__text">Завтра в девять у калитки, захвати секатор.</span>
						</span>
						<span class="list-row__side">
							<time class="list-row__time">19:49</time>
							<span class="badge">2</span>
						</span>
					</button>
				</li>
				<li>
					<button type="button" class="list-row list-row--read">
						<span class="list-row__lead list-row__lead--accent" aria-hidden="true">
							<IconEnvelope />
						</span>
						<span class="list-row__main">
							<span class="list-row__title">Новое сообщение от Бориса</span>
							<span class="list-row__text">Красота!</span>
						</span>
						<span class="list-row__side">
							<span class="list-row__time">вчера</span>
						</span>
					</button>
				</li>
			</ul>
			<div>
				<label class="set-row">
					<span class="set-row__text">
						Сообщать о прочтении
						<small class="t-hint">Собеседник увидит, что вы открыли переписку.</small>
					</span>
					<input type="checkbox" class="toggle" checked />
				</label>
				<div class="set-row">
					<span class="set-row__text">Язык интерфейса</span>
					<select class="set-row__control">
						<option>Русский</option>
					</select>
				</div>
			</div>
			<div class="stack" style={{ "--gap": "var(--space-3xs)", maxInlineSize: "18rem" }}>
				<button type="button" class="nav-item" aria-current="page">
					<IconChatBubble class="icon nav-item__icon" aria-hidden="true" />
					<span class="nav-item__text">
						<span class="nav-item__label">Чаты</span>
					</span>
					<span class="badge">3</span>
				</button>
				<button type="button" class="nav-item nav-item--unread">
					<span class="nav-item__ava">
						<Avatar name="Кружок" size="s" />
						<span class="ava-dot dot dot--ring" aria-hidden="true" />
					</span>
					<span class="nav-item__label">Кружок садоводов</span>
				</button>
			</div>
		</div>
	);
}

function Board() {
	return (
		<div class="stack" style={{ "--gap": "var(--space-l)" }}>
			<Text />
			<Avatars />
			<Marks />
			<Switches />
			<Rows />
		</div>
	);
}

export default function UiShowcase() {
	return (
		<main class="dev-showcase stack" style={{ "--gap": "var(--space-m)" }}>
			<h1>Компоненты — витрина</h1>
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
		</main>
	);
}
