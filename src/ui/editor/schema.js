import { Schema } from "prosemirror-model";
import { addListNodes } from "prosemirror-schema-list";
import OrderedMap from "orderedmap";
import { safeHref } from "../../core/markdown/sanitize.js";

// Что показать на плашке картинки и в её подсказке: подпись, title, имя файла из адреса.
// Технический адрес вложения (att:<хэш>) человеку ничего не говорит — вместо него значок.
export function imageLabel({ src, alt, title }) {
	if (alt) return alt;
	if (title) return title;
	const s = String(src || "");
	if (/^https?:/i.test(s)) {
		try {
			const name = decodeURIComponent(new URL(s).pathname.split("/").filter(Boolean).pop() || "");
			if (name) return name;
		} catch {
			// битый адрес — значок ниже
		}
	}
	return "🖼";
}

const baseNodes = {
	doc: { content: "block+" },
	paragraph: { content: "inline*", group: "block", parseDOM: [{ tag: "p" }], toDOM: () => ["p", 0] },
	heading: {
		attrs: { level: { default: 1 } },
		content: "inline*",
		group: "block",
		defining: true,
		parseDOM: [{ tag: "h1", attrs: { level: 1 } }, { tag: "h2", attrs: { level: 2 } }, { tag: "h3", attrs: { level: 3 } }],
		toDOM: (node) => ["h" + node.attrs.level, 0],
	},
	blockquote: { content: "block+", group: "block", defining: true, parseDOM: [{ tag: "blockquote" }], toDOM: () => ["blockquote", 0] },
	code_block: {
		content: "text*",
		marks: "",
		group: "block",
		code: true,
		defining: true,
		attrs: { lang: { default: null } },
		parseDOM: [{ tag: "pre", preserveWhitespace: "full", getAttrs: (dom) => ({ lang: dom.querySelector("code")?.getAttribute("data-lang") ?? null }) }],
		toDOM: (node) => ["pre", ["code", { "data-lang": node.attrs.lang }, 0]],
	},
	horizontal_rule: { group: "block", parseDOM: [{ tag: "hr" }], toDOM: () => ["hr"] },
	text: { group: "inline" },
	// Перенос строки внутри абзаца (Markdown «\» или два пробела в конце строки; Shift+Enter).
	hard_break: { inline: true, group: "inline", selectable: false, parseDOM: [{ tag: "br" }], toDOM: () => ["br"] },
	// Картинка из исходника ![подпись](адрес) — хранится, чтобы правка поста её не теряла. В редакторе
	// видна подписью (как и раньше), сама картинка не грузится: чужие адреса не трогаем.
	image: {
		inline: true,
		group: "inline",
		atom: true,
		attrs: { src: {}, alt: { default: "" }, title: { default: null } },
		// Исходные alt/title — в data-атрибутах: видимый текст и подсказка плашки — для человека
		// (подпись, имя файла), и при копировании внутри редактора не должны попасть в Markdown.
		parseDOM: [{
			tag: "span[data-md-image]",
			getAttrs: (dom) => ({
				src: dom.getAttribute("data-md-image"),
				alt: dom.getAttribute("data-md-alt") ?? dom.textContent ?? "",
				title: dom.getAttribute("data-md-title"),
			}),
		}],
		toDOM: (node) => {
			const label = imageLabel(node.attrs);
			const attrs = { "data-md-image": node.attrs.src, "data-md-alt": node.attrs.alt || "", title: label };
			if (node.attrs.title != null) attrs["data-md-title"] = node.attrs.title;
			return ["span", attrs, label];
		},
	},
};

const nodes = addListNodes(OrderedMap.from(baseNodes), "paragraph block*", "block");

const marks = {
	strong: { parseDOM: [{ tag: "strong" }, { tag: "b" }], toDOM: () => ["strong", 0] },
	em: { parseDOM: [{ tag: "i" }, { tag: "em" }], toDOM: () => ["em", 0] },
	code: { code: true, parseDOM: [{ tag: "code" }], toDOM: () => ["code", 0] },
	link: {
		attrs: { href: {} },
		inclusive: false,
		parseDOM: [{
			tag: "a[href]",
			getAttrs: (dom) => {
				const href = safeHref(dom.getAttribute("href"));
				// false снимает метку: вставка <a href="javascript:"> из чужой
				// страницы не должна остаться кликабельной в редакторе.
				return href ? { href } : false;
			},
		}],
		toDOM: (mark) => ["a", { href: safeHref(mark.attrs.href) || "about:blank", target: "_blank", rel: "noopener noreferrer" }, 0],
	},
};

export const schema = new Schema({ nodes, marks });
