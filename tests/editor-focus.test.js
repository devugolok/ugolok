import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, TextSelection } from "prosemirror-state";
import { schema } from "../src/ui/editor/schema.js";
import { headingOutline, activeHeadingIndex, currentBlockRange } from "../src/ui/editor/focus.js";

const doc = schema.node("doc", null, [
	schema.node("heading", { level: 1 }, [schema.text("Один")]),
	schema.node("paragraph", null, [schema.text("текст")]),
	schema.node("heading", { level: 2 }, []),
	schema.node("heading", { level: 2 }, [schema.text("Два")]),
]);

test("карта текста: заголовки по порядку, пустые пропущены", () => {
	const o = headingOutline(doc);
	assert.deepEqual(o.map((h) => [h.text, h.level]), [["Один", 1], ["Два", 2]]);
	assert.equal(activeHeadingIndex(o, 0), 0);
	assert.equal(activeHeadingIndex(o, o[1].pos + 1), 1);
	assert.equal(activeHeadingIndex([], 5), -1);
});

test("текущий блок — верхнеуровневый узел с курсором", () => {
	const state = EditorState.create({ doc, selection: TextSelection.create(doc, 8) });
	const r = currentBlockRange(state);
	assert.equal(state.doc.nodeAt(r.from).type.name, "paragraph");
	assert.equal(r.to - r.from, state.doc.nodeAt(r.from).nodeSize);
});
