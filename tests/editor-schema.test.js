import { test } from "node:test";
import assert from "node:assert/strict";
import { schema, imageLabel } from "../src/ui/editor/schema.js";

// --- узлы: ровно то, что нужно, ничего лишнего ---
// Прежний запрет image/hard_break (этап C) снят 2026-10-22: без этих узлов правка поста молча
// стирала картинки и переносы строк. Смысл запрета сохранён инвариантами ниже: редактор не
// создаёт <img> и не грузит чужие адреса, вставленный из браузера <img> узлом не становится.

test("schema: узлы верхнего уровня — ровно ожидаемый набор", () => {
	const nodeNames = Object.keys(schema.nodes).sort();
	assert.deepEqual(nodeNames, ["blockquote", "bullet_list", "code_block", "doc", "hard_break", "heading", "horizontal_rule", "image", "list_item", "ordered_list", "paragraph", "text"].sort());
});

test("schema: image — атом, в DOM редактора это подпись в <span>, не <img> (адрес не загружается)", () => {
	const node = schema.nodes.image.create({ src: "https://evil.example/px.png", alt: "подпись" });
	const spec = schema.nodes.image.spec.toDOM(node);
	assert.equal(spec[0], "span");
	assert.equal(spec[2], "подпись");
	assert.ok(!JSON.stringify(spec).includes('"img"'));
	assert.ok(schema.nodes.image.spec.atom);
});

test("schema: вставленный <img> не разбирается в узел image (только наш span[data-md-image])", () => {
	const tags = schema.nodes.image.spec.parseDOM.map((r) => r.tag);
	assert.deepEqual(tags, ["span[data-md-image]"]);
});

test("schema: hard_break — <br>, только внутри строки", () => {
	assert.deepEqual(schema.nodes.hard_break.spec.toDOM(), ["br"]);
	assert.ok(schema.nodes.hard_break.isInline);
});

// --- марки: ровно ожидаемый набор ---

test("schema: марки — ровно strong/em/code/link, ничего лишнего", () => {
	const markNames = Object.keys(schema.marks).sort();
	assert.deepEqual(markNames, ["code", "em", "link", "strong"].sort());
});

test("schema: heading допускает level 1-3 через parseDOM", () => {
	const levels = schema.nodes.heading.spec.parseDOM.map((rule) => rule.attrs.level);
	assert.deepEqual(levels.sort(), [1, 2, 3]);
});

// --- документ строится и валиден ---

test("schema: минимальный валидный doc — один пустой paragraph", () => {
	const doc = schema.node("doc", null, [schema.node("paragraph")]);
	assert.doesNotThrow(() => doc.check());
});

test("schema: doc с heading level=2 корректен", () => {
	const doc = schema.node("doc", null, [schema.node("heading", { level: 2 }, schema.text("H"))]);
	assert.doesNotThrow(() => doc.check());
	assert.equal(doc.firstChild.attrs.level, 2);
});

test("schema: bullet_list/ordered_list/list_item создаются и валидны (prosemirror-schema-list)", () => {
	const item = schema.node("list_item", null, [schema.node("paragraph", null, schema.text("x"))]);
	const bulletDoc = schema.node("doc", null, [schema.node("bullet_list", null, [item])]);
	assert.doesNotThrow(() => bulletDoc.check());
	const orderedDoc = schema.node("doc", null, [schema.node("ordered_list", { order: 3 }, [item])]);
	assert.doesNotThrow(() => orderedDoc.check());
	assert.equal(orderedDoc.firstChild.attrs.order, 3);
});

test("schema: blockquote с несколькими paragraph валиден", () => {
	const doc = schema.node("doc", null, [
		schema.node("blockquote", null, [schema.node("paragraph", null, schema.text("a")), schema.node("paragraph", null, schema.text("b"))]),
	]);
	assert.doesNotThrow(() => doc.check());
});

test("schema: code_block не допускает марки на своём тексте (marks: '')", () => {
	assert.equal(schema.nodes.code_block.spec.marks, "");
});

test("schema: horizontal_rule — блочный узел без содержимого", () => {
	const doc = schema.node("doc", null, [schema.node("paragraph"), schema.node("horizontal_rule"), schema.node("paragraph")]);
	assert.doesNotThrow(() => doc.check());
});

// --- марки применяются корректно ---

test("schema: marks strong/em/code/link создаются", () => {
	assert.doesNotThrow(() => schema.marks.strong.create());
	assert.doesNotThrow(() => schema.marks.em.create());
	assert.doesNotThrow(() => schema.marks.code.create());
	assert.doesNotThrow(() => schema.marks.link.create({ href: "https://example.com" }));
});

test("schema: text с несколькими марками одновременно (strong+em) валиден", () => {
	const strongMark = schema.marks.strong.create();
	const emMark = schema.marks.em.create();
	const textNode = schema.text("bi", [strongMark, emMark]);
	const doc = schema.node("doc", null, [schema.node("paragraph", null, textNode)]);
	assert.doesNotThrow(() => doc.check());
});

test("schema: подсказка плашки картинки — подпись или имя файла, не технический адрес att:", () => {
	const att = "att:5f1c0a9b2e7d4c3a";
	const withAlt = schema.nodes.image.spec.toDOM(schema.nodes.image.create({ src: att, alt: "кот на окне" }));
	assert.equal(withAlt[1].title, "кот на окне");
	assert.equal(withAlt[2], "кот на окне");
	const bare = schema.nodes.image.spec.toDOM(schema.nodes.image.create({ src: att, alt: "" }));
	assert.ok(!bare[1].title.includes("att:"), "в подсказке нет att:");
	assert.ok(!bare[2].includes("att:"), "на плашке нет att:");
	assert.equal(imageLabel({ src: "https://example.org/pics/%D0%BA%D0%BE%D1%82.png", alt: "" }), "кот.png");
	assert.equal(imageLabel({ src: att, alt: "", title: "подпись из title" }), "подпись из title");
});

test("schema: плашка картинки разбирается обратно без подмены alt/title видимым текстом", () => {
	const node = schema.nodes.image.create({ src: "att:abc", alt: "", title: null });
	const [tag, attrs, text] = schema.nodes.image.spec.toDOM(node);
	const rule = schema.nodes.image.spec.parseDOM[0];
	const fake = { textContent: text, getAttribute: (k) => (k in attrs ? String(attrs[k]) : null) };
	assert.equal(tag, "span");
	assert.deepEqual(rule.getAttrs(fake), { src: "att:abc", alt: "", title: null });
});
