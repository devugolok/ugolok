import { Plugin } from "prosemirror-state";
import { Slice } from "prosemirror-model";
import { schema } from "./schema.js";
import { fromMdast } from "./from-mdast.js";
import { parseRich } from "../../core/markdown/parse.js";

// Вставка текста, написанного как Markdown (из конвертера, чата, заметок, другой программы):
// `# заголовок`, `**жирный**`, оградка ```, `[ссылка](адрес)`, списки. Раньше он попадал в абзац
// буквальными символами, а при сборке исходника `#`, `*`, «`» ещё и экранировались
// (`\#`, `\*\*`) — статья ломалась. Теперь такой текст разбирается тем же разбором, что и
// готовый пост, и вставляется настоящими заголовками, списками, кодом и ссылками.
//
// Не вмешиваемся, когда:
//  • курсор в блоке кода — там нужен буквальный текст;
//  • в буфере уже настоящая разметка (HTML с заголовками/списками/ссылками, или копия из самого
//    редактора) — её разбирает штатная вставка ProseMirror;
//  • зажат Shift (Ctrl/Cmd+Shift+V — «вставить как обычный текст»): человек просит буквально.

const HEADING = /^ {0,3}#{1,6}[ \t]+\S/m;
const FENCE = /^ {0,3}(```|~~~)/m;
const BOLD = /\*\*[^*\n]+\*\*/;
const LINK = /\[[^\]\n]*\]\([^)\s]+\)/;
const LIST_LINE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+\S/gm;
const QUOTE = /^ {0,3}>[ \t]?\S/m;
const RICH_HTML = /<(h[1-6]|ul|ol|li|pre|blockquote|table|strong|em|b|i|a)\b/i;

export function looksLikeMarkdown(text) {
	if (typeof text !== "string" || text.trim() === "") return false;
	if (HEADING.test(text) || FENCE.test(text) || BOLD.test(text) || LINK.test(text)) return true;
	if (QUOTE.test(text) && text.includes("\n")) return true;
	// Одинокая строка «1. что-то» — чаще обычный текст; список — от двух пунктов.
	return (text.match(LIST_LINE) ?? []).length >= 2;
}

// Содержимое для вставки: doc из Markdown. Один абзац встраивается в текст (открытая со всех сторон
// срезка), несколько блоков — как есть.
export function markdownToSlice(text) {
	const doc = fromMdast(parseRich(text.replace(/\r\n?/g, "\n")));
	const single = doc.childCount === 1 && doc.firstChild.type === schema.nodes.paragraph;
	return single ? new Slice(doc.content, 1, 1) : new Slice(doc.content, 0, 0);
}

export function pasteMarkdownTransaction(state, text) {
	if (state.selection.$from.parent.type.spec.code) return null;
	if (!looksLikeMarkdown(text)) return null;
	return state.tr.replaceSelection(markdownToSlice(text)).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste");
}

export function handleMarkdownPaste(view, event) {
	const data = event?.clipboardData;
	if (!data) return false;
	if (view.input?.shiftKey) return false;
	const html = data.getData("text/html") ?? "";
	if (html.includes("data-pm-slice") || RICH_HTML.test(html)) return false;
	const tr = pasteMarkdownTransaction(view.state, data.getData("text/plain") ?? "");
	if (!tr) return false;
	view.dispatch(tr);
	event.preventDefault?.();
	return true;
}

export const markdownPastePlugin = new Plugin({ props: { handlePaste: handleMarkdownPaste } });
