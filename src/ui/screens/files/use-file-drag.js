// Перетаскивание строк «Файлов» в папки (вынесено из screens/files/index.jsx, 2026-10-22).
import { useState } from "preact/hooks";
import { treeState, moveNode } from "../../signals/files.js";
import { PreconditionError, targetInsideSubtree } from "../../../domain/files/ops.js";
import { errorMessage as translateErrorMessage } from "../../signals/i18n.js";

// Что тащим: всё выделение, если строка из выделения размером >1, иначе только её.
export function dragIdsFor(selected, entryId) {
	return selected.has(entryId) && selected.size > 1 ? [...selected] : [entryId];
}

// Можно ли бросить в папку: не в саму себя и не внутрь своего поддерева.
export function canDropInto(S, draggedIds, targetId) {
	if (!draggedIds) return false;
	if (draggedIds.includes(targetId)) return false;
	return !draggedIds.some((id) => targetInsideSubtree(S, id, targetId));
}

function errorMessage(result) {
	return result instanceof PreconditionError ? translateErrorMessage(result) : null;
}

export function useFileDrag({ selected, setSelected, setError }) {
	// Drag-and-drop (§7 TASK.md, честно отложено в И3 — PLAN.md "перетаскивание
	// мышью... drag — нет"). draggedIds — что тащим (весь selected, если тащим
	// элемент ИЗ выделения размером >1, иначе только сам элемент); dragOverId —
	// папка-цель под курсором, для подсветки. Валидность цели (d∉subtree(n))
	// проверяется НА КАЖДЫЙ кадр наведения (§7 TASK.md п.211: восхождением, не
	// спуском) — targetInsideSubtree (ops.js) переиспользован напрямую из
	// предусловия move(), не переизобретён здесь.
	const [draggedIds, setDraggedIds] = useState(null);
	const [dragOverId, setDragOverId] = useState(null);

	function isValidDropTarget(targetId) {
		return canDropInto(treeState.value, draggedIds, targetId);
	}

	function handleRowDragStart(entry, e) {
		const ids = dragIdsFor(selected, entry.id);
		setDraggedIds(ids);
		e.dataTransfer.effectAllowed = "move";
		e.dataTransfer.setData("text/plain", entry.displayName);
	}

	function handleRowDragEnd() {
		setDraggedIds(null);
		setDragOverId(null);
	}

	function handleFolderDragOver(entry, e) {
		if (!isValidDropTarget(entry.id)) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = "move";
		if (dragOverId !== entry.id) setDragOverId(entry.id);
	}

	function handleFolderDragLeave(entry) {
		setDragOverId((cur) => (cur === entry.id ? null : cur));
	}

	async function handleFolderDrop(entry, e) {
		e.preventDefault();
		const ids = draggedIds;
		const valid = isValidDropTarget(entry.id);
		setDraggedIds(null);
		setDragOverId(null);
		if (!ids || !valid) return;
		for (const id of ids) {
			const result = await moveNode(id, entry.id);
			const message = errorMessage(result);
			if (message) {
				setError(message);
				return;
			}
		}
		setError("");
		setSelected(new Set());
	}

	return { draggedIds, dragOverId, handleRowDragStart, handleRowDragEnd, handleFolderDragOver, handleFolderDragLeave, handleFolderDrop };
}
