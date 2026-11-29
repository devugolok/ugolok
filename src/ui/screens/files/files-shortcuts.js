// Клавиши экрана «Файлы» (§7 TASK.md: Ctrl/Cmd+C / X / V / Z, Delete/Backspace, F2) — чистая
// функция: какое действие выполнить на нажатие (или null). Вынесено из screens/files/index.jsx.
// Набор текста в поле (переименование, новая папка, поиск) не перехватывается.
export function isTypingTarget(target) {
	const tag = target?.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || Boolean(target?.isContentEditable);
}

// ctx: { selectedCount, hasClipboard, active } — active=false: «Общие» или Корзина, клавиши не работают.
export function filesShortcut(e, { selectedCount, hasClipboard, active = true }) {
	if (isTypingTarget(e.target)) return null;
	if (!active) return null;
	const mod = e.ctrlKey || e.metaKey;
	const key = String(e.key ?? "").toLowerCase();
	if (mod && key === "c") return selectedCount > 0 ? "copy" : null;
	if (mod && key === "x") return selectedCount > 0 ? "cut" : null;
	if (mod && key === "v") return hasClipboard ? "paste" : null;
	if (mod && key === "z") return "undo";
	if (e.key === "Delete" || e.key === "Backspace") return selectedCount > 0 ? "delete" : null;
	if (e.key === "F2") return selectedCount === 1 ? "rename" : null;
	return null;
}
