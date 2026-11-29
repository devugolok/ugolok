// Ссылка в редакторе поста: что сейчас под курсором/выделением и как поставить/убрать.
import { schema } from "./schema.js";
import { safeHref } from "../../core/markdown/sanitize.js";
import { normalizeUrl } from "../../core/markdown/linkify.js";

// Протяжённость ссылки в позиции pos (внутри неё или курсор сразу за ней) — или null.
function linkExtent(state, pos) {
	const $pos = state.doc.resolve(pos);
	if (!$pos.parent.isTextblock) return null;
	const runs = [];
	let at = $pos.start();
	$pos.parent.forEach((child) => {
		runs.push({ from: at, to: at + child.nodeSize, mark: schema.marks.link.isInSet(child.marks) });
		at += child.nodeSize;
	});
	let idx = runs.findIndex((r) => r.mark && r.from <= pos && pos < r.to);
	if (idx === -1) idx = runs.findIndex((r) => r.mark && r.to === pos);
	if (idx === -1) return null;
	const href = runs[idx].mark.attrs.href;
	let first = idx;
	let last = idx;
	while (first > 0 && runs[first - 1].mark?.attrs.href === href) first--;
	while (last < runs.length - 1 && runs[last + 1].mark?.attrs.href === href) last++;
	return { from: runs[first].from, to: runs[last].to, href };
}

// -> { from, to, text, href | null }: что правит панель ссылки. Курсор или выделение внутри
// ссылки — вся ссылка; иначе — выделение как есть (пустое — вставка новой).
export function linkTarget(state) {
	const { from, to, empty } = state.selection;
	const ext = linkExtent(state, from);
	if (ext && (empty || to <= ext.to)) return { from: ext.from, to: ext.to, text: state.doc.textBetween(ext.from, ext.to), href: ext.href };
	return { from, to, text: state.doc.textBetween(from, to), href: null };
}

// Поставить ссылку на target (из linkTarget). url проверяется так же, как при показе
// (safeHref): небезопасный -> false и документ не трогаем. «example.com» -> https://example.com.
export function applyLink(view, target, url, text) {
	const href = safeHref(normalizeUrl((url ?? "").trim()));
	if (href === null) return false;
	const label = (text ?? "").length > 0 ? text : target.text || href;
	const mark = schema.marks.link.create({ href });
	let tr = view.state.tr;
	if (label === target.text && target.from !== target.to) {
		tr = tr.removeMark(target.from, target.to, schema.marks.link).addMark(target.from, target.to, mark);
	} else {
		const marks = view.state.doc.resolve(target.from).marks().filter((m) => m.type !== schema.marks.link);
		tr = tr.replaceWith(target.from, target.to, schema.text(label, [...marks, mark]));
	}
	view.dispatch(tr);
	view.focus();
	return true;
}

export function removeLink(view, target) {
	view.dispatch(view.state.tr.removeMark(target.from, target.to, schema.marks.link));
	view.focus();
}
