import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, TextSelection } from "prosemirror-state";
import { schema } from "../src/ui/editor/schema.js";
import { fromMdast } from "../src/ui/editor/from-mdast.js";
import { toMarkdownSource } from "../src/ui/editor/to-mdast.js";
import { parseRich } from "../src/core/markdown/parse.js";
import { looksLikeMarkdown, pasteMarkdownTransaction, handleMarkdownPaste } from "../src/ui/editor/paste.js";

function emptyState(md = "") {
	return EditorState.create({ doc: fromMdast(parseRich(md)), schema });
}

function paste(state, text) {
	const tr = pasteMarkdownTransaction(state, text);
	return tr ? state.apply(tr) : null;
}

function names(doc) {
	const out = [];
	doc.forEach((n) => out.push(n.type.name + (n.type.name === "heading" ? n.attrs.level : "")));
	return out;
}

test("looksLikeMarkdown: признаки и не-признаки", () => {
	assert.ok(looksLikeMarkdown("# Заголовок\n\nтекст"));
	assert.ok(looksLikeMarkdown("слово **жирное** слово"));
	assert.ok(looksLikeMarkdown("```js\nlet a = 1\n```"));
	assert.ok(looksLikeMarkdown("см. [сайт](https://example.com)"));
	assert.ok(looksLikeMarkdown("- a\n- b"));
	assert.ok(looksLikeMarkdown("> цитата\n> ещё"));
	assert.ok(!looksLikeMarkdown("обычный текст без разметки"));
	assert.ok(!looksLikeMarkdown("1. одинокий пункт"));
	assert.ok(!looksLikeMarkdown("цена 5 * 3 = 15"));
	assert.ok(!looksLikeMarkdown("#хэштег"));
	assert.ok(!looksLikeMarkdown(""));
});

test("вставка заголовка: настоящий heading, а в исходнике нет «\\#»", () => {
	const next = paste(emptyState(), "## Мой раздел\n\nабзац текста");
	assert.deepEqual(names(next.doc), ["heading2", "paragraph"]);
	const md = toMarkdownSource(next.doc);
	assert.equal(md, "## Мой раздел\n\nабзац текста");
	assert.ok(!md.includes("\\#"));
});

test("вставка жирного и кода: метки strong/code, исходник без «\\*\\*» и «\\`»", () => {
	const next = paste(emptyState(), "Это **важно** и `npm run build` вместе");
	const para = next.doc.firstChild;
	const marks = [];
	para.forEach((n) => marks.push([n.text, n.marks.map((m) => m.type.name)]));
	assert.deepEqual(marks, [["Это ", []], ["важно", ["strong"]], [" и ", []], ["npm run build", ["code"]], [" вместе", []]]);
	const md = toMarkdownSource(next.doc);
	assert.ok(!/\\\*|\\`/.test(md), md);
	assert.equal(md, "Это **важно** и `npm run build` вместе");
});

test("вставка оградки js: code_block с языком", () => {
	const next = paste(emptyState(), "```js\nconst a = 1;\nconsole.log(a);\n```");
	const block = next.doc.firstChild;
	assert.equal(block.type.name, "code_block");
	assert.equal(block.attrs.lang, "js");
	assert.equal(block.textContent, "const a = 1;\nconsole.log(a);");
	assert.ok(!toMarkdownSource(next.doc).includes("\\`"));
});

test("вставка списка: bullet_list, а затем нумерованный", () => {
	const next = paste(emptyState(), "- первый\n- второй\n\n1. раз\n2. два");
	assert.deepEqual(names(next.doc), ["bullet_list", "ordered_list"]);
	assert.equal(next.doc.child(0).childCount, 2);
});

test("вставка ссылки: метка link с адресом", () => {
	const next = paste(emptyState(), "читай [Уголок](https://ugolok.tech)");
	let href = null;
	next.doc.firstChild.forEach((n) => n.marks.forEach((m) => m.type.name === "link" && (href = m.attrs.href)));
	assert.equal(href, "https://ugolok.tech");
});

test("эскейпы конвертера: «\\_» и «\\*» из чужого Markdown становятся обычными символами", () => {
	const next = paste(emptyState(), "# snake\\_case\n\nцена 2 \\* 3 и **ok**");
	assert.equal(next.doc.child(0).textContent, "snake_case");
	assert.ok(next.doc.child(1).textContent.startsWith("цена 2 * 3 и "));
	// при сборке «_» и «*» экранируются ровно настолько, насколько требует Markdown, повторный разбор даёт то же дерево
	const md = toMarkdownSource(next.doc);
	assert.equal(toMarkdownSource(fromMdast(parseRich(md))), md);
});

test("вставка внутрь абзаца встраивается в текст, не разбивает его на два", () => {
	let state = emptyState("начало конец");
	state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 8)));
	const next = paste(state, "**жир**");
	assert.equal(next.doc.childCount, 1);
	assert.equal(next.doc.textContent, "начало жирконец");
});

test("курсор в блоке кода: не вмешиваемся", () => {
	let state = emptyState("```\nx\n```");
	state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)));
	assert.equal(pasteMarkdownTransaction(state, "# не заголовок"), null);
});

test("обычный текст не перехватывается", () => {
	assert.equal(pasteMarkdownTransaction(emptyState(), "просто слова"), null);
});

test("напечатанные «*» по-прежнему экранируются в исходнике", () => {
	const doc = schema.node("doc", null, [schema.node("paragraph", null, schema.text("2 * 3 * 4 и _x_"))]);
	assert.equal(toMarkdownSource(doc), "2 \\* 3 \\* 4 и \\_x\\_");
});

function fakeView(state, input = {}) {
	return {
		state,
		input,
		dispatched: null,
		dispatch(tr) {
			this.dispatched = tr;
		},
	};
}
function fakeEvent(text, html = "") {
	return { prevented: false, preventDefault() { this.prevented = true; }, clipboardData: { getData: (type) => (type === "text/html" ? html : text) } };
}

test("handlePaste: Markdown из буфера перехватывается и вставляется", () => {
	const view = fakeView(emptyState());
	const ev = fakeEvent("# Заголовок");
	assert.equal(handleMarkdownPaste(view, ev), true);
	assert.ok(view.dispatched);
	assert.ok(ev.prevented);
});

test("handlePaste: HTML с настоящей разметкой, копия из редактора и Shift — штатная вставка", () => {
	for (const [html, input] of [["<h1>x</h1>", {}], ['<p data-pm-slice="1 1 []">x</p>', {}], ["", { shiftKey: true }]]) {
		const view = fakeView(emptyState(), input);
		assert.equal(handleMarkdownPaste(view, fakeEvent("# Заголовок", html)), false);
		assert.equal(view.dispatched, null);
	}
});
