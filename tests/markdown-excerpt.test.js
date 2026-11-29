import { test } from "node:test";
import assert from "node:assert/strict";
import { excerptBlocks, excerptText, clipText } from "../src/core/markdown/excerpt.js";

test("excerpt: маркированный список — каждый пункт своей строкой с «•»", () => {
	const text = excerptText(excerptBlocks("Покупки:\n\n- хлеб\n- **молоко**\n- сыр"));
	assert.equal(text, "Покупки:\n• хлеб\n• молоко\n• сыр");
});

test("excerpt: нумерованный список держит номер и start", () => {
	assert.equal(excerptText(excerptBlocks("3. три\n4. четыре")), "3. три\n4. четыре");
});

test("excerpt: заголовок — блок heading с текстом без #", () => {
	const blocks = excerptBlocks("## План *на* неделю\n\nТекст");
	assert.deepEqual(blocks[0], { type: "heading", depth: 2, text: "План на неделю" });
	assert.equal(blocks[1].text, "Текст");
});

test("excerpt: код, картинки, att-ссылки и разделитель пропущены", () => {
	const src = "До\n\n```js\nconst x = 1;\n```\n\n![кот](att:abc123)\n\n---\n\nПосле `code` [ссылка](https://x.y)";
	assert.equal(excerptText(excerptBlocks(src)), "До\nПосле code ссылка");
});

test("excerpt: цитата — её абзацы, вложенный список — тоже пунктами", () => {
	const src = "> мысль\n\n- a\n  - b";
	assert.equal(excerptText(excerptBlocks(src)), "мысль\n• a\n• b");
});

test("excerpt: мягкие переносы внутри абзаца схлопываются в пробел", () => {
	assert.equal(excerptText(excerptBlocks("одна\nдве\n\nтри")), "одна две\nтри");
});

test("excerpt: пустой исход и картинка без текста — пустой список блоков", () => {
	assert.deepEqual(excerptBlocks(""), []);
	assert.deepEqual(excerptBlocks("![](att:x)"), []);
});

test("excerpt: maxBlocks ограничивает число блоков", () => {
	const src = Array.from({ length: 30 }, (_, i) => `- p${i}`).join("\n");
	assert.equal(excerptBlocks(src, { maxBlocks: 5 }).length, 5);
});

test("clipText: режет по границе слова и ставит многоточие", () => {
	assert.equal(clipText("короткий", 20), "короткий");
	assert.equal(clipText("раз два три четыре пять", 14), "раз два три\u2026");
});
