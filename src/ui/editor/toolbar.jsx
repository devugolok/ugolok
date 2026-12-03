import { useState, useEffect } from "preact/hooks";
import { toggleMark, setBlockType, wrapIn } from "prosemirror-commands";
import { undo, redo, undoDepth, redoDepth } from "prosemirror-history";
import { wrapInList } from "prosemirror-schema-list";
import { schema } from "./schema.js";
import LinkSheet from "./link-sheet.jsx";
import { t } from "../signals/i18n.js";
import IconFormatBold from "../icons/format-bold.jsx";
import IconFormatItalic from "../icons/format-italic.jsx";
import IconFormatQuote from "../icons/format-quote.jsx";
import IconFormatList from "../icons/format-list.jsx";
import IconFormatListNumbers from "../icons/format-list-numbers.jsx";
import IconFormatUndo from "../icons/format-undo.jsx";
import IconFormatRedo from "../icons/format-redo.jsx";
import IconImageSquare from "../icons/image-square.jsx";
import IconDotsHorizontal from "../icons/dots-horizontal.jsx";
import IconCross from "../icons/cross.jsx";
import IconFormatLink from "../icons/format-link.jsx";
import IconFormatHeading from "../icons/format-heading.jsx";
import IconFormatCode from "../icons/format-code-block.jsx";
import IconParagraph from "../icons/paragraph.jsx";

function isMarkActive(state, markType) {
	const { from, to, empty, $from } = state.selection;
	if (empty) return !!markType.isInSet(state.storedMarks || $from.marks());
	return state.doc.rangeHasMark(from, to, markType);
}

function runCommand(view, command) {
	if (!view) return;
	command(view.state, view.dispatch, view);
	view.focus();
}

function cycleHeading(view) {
	if (!view) return;
	const parent = view.state.selection.$from.parent;
	const isHeading = parent.type === schema.nodes.heading;
	const currentLevel = isHeading ? parent.attrs.level : 0;
	const nextLevel = currentLevel >= 3 ? 0 : currentLevel + 1;
	if (nextLevel === 0) {
		runCommand(view, setBlockType(schema.nodes.paragraph));
	} else {
		runCommand(view, setBlockType(schema.nodes.heading, { level: nextLevel }));
	}
}

function toggleCodeBlock(view) {
	if (!view) return;
	const parent = view.state.selection.$from.parent;
	if (parent.type === schema.nodes.code_block) {
		runCommand(view, setBlockType(schema.nodes.paragraph));
	} else {
		runCommand(view, setBlockType(schema.nodes.code_block, { lang: null }));
	}
}

function ToolbarButton({ label, pressed, disabled, onClick, children, variant }) {
	return (
		<button
			type="button"
			class={"post-editor-toolbar-btn" + (variant ? " post-editor-toolbar-btn--" + variant : "")}
			aria-pressed={pressed === undefined ? undefined : String(pressed)}
			aria-label={label}
			title={label}
			disabled={disabled}
			onClick={onClick}
		>
			{children}
		</button>
	);
}

function Separator() {
	return <span class="post-editor-toolbar__sep" aria-hidden="true" />;
}

// «Ещё» на телефоне: остальные действия — листом снизу (тот же .sheet, что «Доступ» в Файлах).
function MoreSheet({ actions, onClose }) {
	useEffect(() => {
		function onKey(e) {
			if (e.key === "Escape") onClose();
		}
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);
	return (
		<div class="sheet-backdrop" onClick={onClose}>
			<section class="sheet" role="dialog" aria-modal="true" aria-label={t("postEditor.moreTitle")} onClick={(e) => e.stopPropagation()}>
				<div class="sheet__grip" aria-hidden="true" />
				<header class="sheet__head">
					<h2 class="sheet__title">{t("postEditor.moreTitle")}</h2>
					<button type="button" class="icon-btn" onClick={onClose} aria-label={t("common.close")} title={t("common.close")}>
						<IconCross />
					</button>
				</header>
				<div class="sheet__actions">
					{actions.map((a) => (
						<button
							key={a.id}
							type="button"
							class="sheet-action"
							aria-pressed={a.pressed === undefined ? undefined : String(a.pressed)}
							onClick={() => {
								onClose();
								a.run();
							}}
						>
							{a.icon} {a.label}
						</button>
					))}
				</div>
			</section>
		</div>
	);
}

// Панель: на телефоне ↶ ↷ B I 🔗 ⋯ (остальное в листе «Ещё»), шире — всё одной строкой:
// ↶ ↷ | B I | H | цитата | списки | код | ссылка | картинка. Что прятать — решает CSS
// (.post-editor-toolbar-btn--wide / --more), разметка одна.
// onImage — вставить картинку (форма поста загружает её как вложение); нет — нет и кнопки.
// room — панель в «Тихой комнате»: { vertical, focus, onFocusToggle }. Круглые кнопки колонкой
// (vertical, компьютер) или плавающей полосой внизу (планшет) и в конце — «Фокус на абзаце».
export default function PostEditorToolbar({ view, heading, onImage, room = null }) {
	const rootClass = room ? "post-editor-toolbar post-editor-toolbar--room" : "post-editor-toolbar";
	const [moreOpen, setMoreOpen] = useState(false);
	const [linkOpen, setLinkOpen] = useState(false);
	if (!view) {
		return (
			<div class={rootClass}>
				{heading && <strong class="post-editor-toolbar__title">{heading}</strong>}
			</div>
		);
	}
	const state = view.state;
	const parentType = state.selection.$from.parent.type;
	const items = {
		heading: { id: "heading", label: t("postEditor.headingAria"), icon: <IconFormatHeading />, pressed: parentType === schema.nodes.heading, run: () => cycleHeading(view) },
		quote: { id: "quote", label: t("markdownToolbar.quoteAria"), icon: <IconFormatQuote />, run: () => runCommand(view, wrapIn(schema.nodes.blockquote)) },
		bullets: { id: "bullets", label: t("postEditor.bulletListAria"), icon: <IconFormatList />, run: () => runCommand(view, wrapInList(schema.nodes.bullet_list)) },
		numbers: { id: "numbers", label: t("postEditor.orderedListAria"), icon: <IconFormatListNumbers />, run: () => runCommand(view, wrapInList(schema.nodes.ordered_list)) },
		code: { id: "code", label: t("postEditor.codeAria"), icon: <IconFormatCode />, pressed: parentType === schema.nodes.code_block, run: () => toggleCodeBlock(view) },
		image: onImage ? { id: "image", label: t("postEditor.imageAria"), icon: <IconImageSquare />, run: () => onImage() } : null,
	};
	const wide = (item) =>
		item && (
			<ToolbarButton label={item.label} pressed={item.pressed} onClick={item.run} variant="wide">
				{item.icon}
			</ToolbarButton>
		);

	return (
		<div class={rootClass}>
			{heading && <strong class="post-editor-toolbar__title">{heading}</strong>}
			<div class="post-editor-toolbar__row" role="toolbar" aria-label={t("postEditor.toolbarAria")} aria-orientation={room ? (room.vertical ? "vertical" : "horizontal") : undefined}>
				<ToolbarButton label={t("postEditor.undoAria")} disabled={undoDepth(state) === 0} onClick={() => runCommand(view, undo)}>
					<IconFormatUndo />
				</ToolbarButton>
				<ToolbarButton label={t("postEditor.redoAria")} disabled={redoDepth(state) === 0} onClick={() => runCommand(view, redo)}>
					<IconFormatRedo />
				</ToolbarButton>
				<Separator />
				<ToolbarButton label={t("markdownToolbar.boldAria")} pressed={isMarkActive(state, schema.marks.strong)} onClick={() => runCommand(view, toggleMark(schema.marks.strong))}>
					<IconFormatBold />
				</ToolbarButton>
				<ToolbarButton label={t("markdownToolbar.italicAria")} pressed={isMarkActive(state, schema.marks.em)} onClick={() => runCommand(view, toggleMark(schema.marks.em))}>
					<IconFormatItalic />
				</ToolbarButton>
				<Separator />
				{wide(items.heading)}
				{wide(items.quote)}
				{wide(items.bullets)}
				{wide(items.numbers)}
				{wide(items.code)}
				<ToolbarButton label={t("markdownToolbar.linkAria")} pressed={isMarkActive(state, schema.marks.link)} onClick={() => setLinkOpen(true)}>
					<IconFormatLink />
				</ToolbarButton>
				{wide(items.image)}
				<ToolbarButton label={t("postEditor.moreAria")} onClick={() => setMoreOpen(true)} variant="more">
					<IconDotsHorizontal />
				</ToolbarButton>
				{room && <Separator />}
				{room && (
					<ToolbarButton label={t("postEditor.room.focusAria")} pressed={room.focus} onClick={room.onFocusToggle}>
						<IconParagraph />
					</ToolbarButton>
				)}
			</div>
			{linkOpen && <LinkSheet view={view} onClose={() => setLinkOpen(false)} />}
			{moreOpen && <MoreSheet actions={[items.heading, items.quote, items.bullets, items.numbers, items.code, items.image].filter(Boolean)} onClose={() => setMoreOpen(false)} />}
		</div>
	);
}
