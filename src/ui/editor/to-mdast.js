import { toMarkdown } from "mdast-util-to-markdown";

// Листовой узел mdast для одного inline-узла ProseMirror (метки strong/em/link — снаружи, в buildInline).
function leafOf(child) {
	if (child.isText) {
		return child.marks.some((m) => m.type.name === "code") ? { type: "inlineCode", value: child.text } : { type: "text", value: child.text };
	}
	if (child.type.name === "hard_break") return { type: "break" };
	if (child.type.name === "image") {
		const { src, alt, title } = child.attrs;
		return { type: "image", url: src, alt: alt || null, title: title ?? null };
	}
	return null;
}

// Снаружи внутрь: strong, em, link (как и раньше). Соседние узлы с одной и той же меткой
// оборачиваются ОДНИМ узлом — «**жир ![a](i)**» не разваливается на «**жир **» + «**![a](i)**».
const MARK_ORDER = ["strong", "em", "link"];
function markKey(child, name) {
	const mark = child.marks.find((m) => m.type.name === name);
	if (!mark) return null;
	return name === "link" ? "link:" + mark.attrs.href : name;
}
function wrap(name, child, children) {
	if (name === "strong") return { type: "strong", children };
	if (name === "em") return { type: "emphasis", children };
	const href = child.marks.find((m) => m.type.name === "link").attrs.href;
	return { type: "link", url: href, title: null, children };
}
function buildInline(items, order = MARK_ORDER) {
	if (order.length === 0) return items.map(leafOf).filter(Boolean);
	const [name, ...rest] = order;
	const out = [];
	for (let i = 0; i < items.length; ) {
		const key = markKey(items[i], name);
		let j = i + 1;
		while (j < items.length && markKey(items[j], name) === key) j += 1;
		const children = buildInline(items.slice(i, j), rest);
		if (key === null) out.push(...children);
		else out.push(wrap(name, items[i], children));
		i = j;
	}
	return out;
}

function convertInlineContent(pmNode) {
	const items = [];
	pmNode.forEach((child) => items.push(child));
	return buildInline(items);
}

// Литералы, которые наш разбор (CommonMark без GFM) читает как обычный текст, а сериализатор
// экранирует «на всякий случай»: «~~» в начале строки (зачёркивание GFM; ~~~ — уже ограда кода,
// его не трогаем) и «[ ]»/«[x]» в начале пункта списка (чекбокс GFM). Без экранирования они
// читаются тем же текстом — возвращаем их как были, чтобы правка поста не портила исходник.
const TASK_RE = /^\\\[([ xX])\]/;
function makeTextHandler(taskTexts) {
	return (node, _parent, state, info) => {
		let out = state.safe(node.value, info);
		out = out.replace(/(^|\n)\\(~~?)(?!~)/g, "$1$2");
		if (taskTexts.has(node) && TASK_RE.test(out)) out = out.slice(1);
		return out;
	};
}

// Первый текст первого абзаца каждого пункта списка — кандидат в «чекбокс».
function collectTaskTexts(tree, set = new Set()) {
	if (tree.type === "listItem") {
		const first = tree.children?.[0];
		const text = first?.type === "paragraph" ? first.children?.[0] : null;
		if (text?.type === "text" && /^\[[ xX]\]/.test(text.value)) set.add(text);
	}
	for (const child of tree.children ?? []) collectTaskTexts(child, set);
	return set;
}

function convertBlockContent(pmNode) {
	const result = [];
	pmNode.forEach((child) => {
		result.push(convertBlockNode(child));
	});
	return result;
}

function convertBlockNode(node) {
	switch (node.type.name) {
		case "heading":
			return { type: "heading", depth: node.attrs.level, children: convertInlineContent(node) };
		case "paragraph":
			return { type: "paragraph", children: convertInlineContent(node) };
		case "blockquote":
			return { type: "blockquote", children: convertBlockContent(node) };
		case "bullet_list":
			return { type: "list", ordered: false, start: null, spread: false, children: convertBlockContent(node) };
		case "ordered_list":
			return { type: "list", ordered: true, start: node.attrs.order, spread: false, children: convertBlockContent(node) };
		case "list_item":
			return { type: "listItem", spread: false, checked: null, children: convertBlockContent(node) };
		case "code_block":
			return { type: "code", lang: node.attrs.lang || null, meta: null, value: node.textContent };
		case "horizontal_rule":
			return { type: "thematicBreak" };
		default:
			return { type: "paragraph", children: convertInlineContent(node) };
	}
}

export function toMdast(pmDoc) {
	return { type: "root", children: convertBlockContent(pmDoc) };
}

export function toMarkdownSource(pmDoc) {
	const tree = toMdast(pmDoc);
	const handlers = { text: makeTextHandler(collectTaskTexts(tree)) };
	return toMarkdown(tree, { bullet: "-", emphasis: "*", strong: "*", rule: "-", handlers }).trim();
}
