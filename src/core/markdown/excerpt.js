// Выдержка записи для карточки ленты: чистый текст по блокам Markdown-дерева, без разметки.
// Абзац и заголовок — строкой, каждый пункт списка — своей строкой с «•» или номером,
// цитата — её абзацами; код, картинки (в т. ч. att:), HTML и разделители пропускаются.
// Строки склеиваются через "\n" — карточка показывает их с white-space: pre-line и
// обрезает по числу строк (line-clamp), поэтому список не сливается в одну строку.
import { parseRich } from "./parse.js";

const SKIP = new Set(["code", "html", "image", "imageReference", "thematicBreak", "definition"]);

function inlineText(node) {
	if (node == null || SKIP.has(node.type)) return "";
	if (node.type === "break") return " ";
	if (typeof node.value === "string") return node.value;
	return Array.isArray(node.children) ? node.children.map(inlineText).join("") : "";
}

const tidy = (s) => s.replace(/\s+/g, " ").trim();

function collect(nodes, out, max) {
	for (const node of nodes) {
		if (out.length >= max) return;
		if (node.type === "heading" || node.type === "paragraph") {
			const text = tidy(inlineText(node));
			if (text) out.push({ type: node.type, text, ...(node.type === "heading" ? { depth: node.depth } : {}) });
		} else if (node.type === "blockquote") {
			collect(node.children, out, max);
		} else if (node.type === "list") {
			const start = typeof node.start === "number" ? node.start : 1;
			node.children.forEach((item, i) => {
				if (out.length >= max) return;
				const lead = item.children.find((c) => c.type === "paragraph" || c.type === "heading");
				const text = lead ? tidy(inlineText(lead)) : "";
				if (text) out.push({ type: "item", marker: node.ordered ? `${start + i}.` : "•", text });
				collect(
					item.children.filter((c) => c !== lead),
					out,
					max,
				);
			});
		}
	}
}

/** Блоки выдержки: [{type:"heading"|"paragraph"|"item", text, depth?, marker?}]. */
export function excerptBlocks(source, { maxBlocks = 12 } = {}) {
	if (!source) return [];
	const out = [];
	collect(parseRich(source).children, out, maxBlocks);
	return out;
}

export function excerptLine(block) {
	return block.type === "item" ? `${block.marker} ${block.text}` : block.text;
}

/** Обрезка по границе слова с «…» — страховка длины поверх line-clamp. */
export function clipText(text, max) {
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.search(/\s\S*$/);
	return (space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd() + "\u2026";
}

export function excerptText(blocks, max = 400) {
	return clipText(blocks.map(excerptLine).join("\n"), max);
}
