import { Plugin, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { schema } from "./schema.js";

// «Тихая комната» редактора: текущий абзац и карта текста.
//
// currentBlockPlugin помечает верхнеуровневый блок с курсором классом post-editor__current.
// Сам он ничего не гасит: приглушает остальное CSS, только когда у .post-editor стоит
// модификатор --focus (режим «фокус на абзаце» включён). Поэтому плагин стоит всегда —
// на телефоне это один класс на одном блоке, без видимого эффекта.
export const CURRENT_BLOCK_CLASS = "post-editor__current";

export function currentBlockRange(state) {
	const { $head } = state.selection;
	if ($head.depth < 1) {
		// Выделен узел верхнего уровня целиком (NodeSelection) — он и текущий.
		const node = state.doc.nodeAt(state.selection.from);
		return node ? { from: state.selection.from, to: state.selection.from + node.nodeSize } : null;
	}
	const from = $head.before(1);
	return { from, to: from + $head.node(1).nodeSize };
}

export const currentBlockPlugin = new Plugin({
	props: {
		decorations(state) {
			const range = currentBlockRange(state);
			if (!range) return DecorationSet.empty;
			return DecorationSet.create(state.doc, [Decoration.node(range.from, range.to, { class: CURRENT_BLOCK_CLASS })]);
		},
	},
});

// Карта текста: заголовки документа по порядку — [{ pos, level, text }].
// pos — позиция узла заголовка; текст без разметки.
export function headingOutline(doc) {
	const out = [];
	doc.forEach((node, offset) => {
		if (node.type === schema.nodes.heading) {
			const text = node.textContent.trim();
			if (text) out.push({ pos: offset, level: node.attrs.level, text });
		}
	});
	return out;
}

// Индекс заголовка, в разделе которого стоит курсор (последний заголовок не ниже позиции), или -1.
export function activeHeadingIndex(outline, pos) {
	let idx = -1;
	for (let i = 0; i < outline.length; i++) {
		if (outline[i].pos <= pos) idx = i;
		else break;
	}
	return idx;
}

// Перейти к заголовку: курсор в конец его текста, прокрутка к нему, фокус в редактор.
export function jumpToHeading(view, pos, { smooth = false } = {}) {
	const node = view.state.doc.nodeAt(pos);
	if (!node) return;
	const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, pos + 1 + node.content.size));
	view.dispatch(tr.scrollIntoView());
	const dom = view.nodeDOM(pos);
	dom?.scrollIntoView?.({ block: "start", behavior: smooth ? "smooth" : "auto" });
	view.focus();
}
