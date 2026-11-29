// Даты узлов «Файлов» (решение 2026-10-21, DESIGN: «Добавлен» / «Изменён (оригинал)»).
//  addedAt    — момент, когда элемент попал в Уголок: загрузка, создание папки,
//               копия или «сохранить себе». Основная дата: списки, плитки, сортировка.
//  modifiedAt — File.lastModified оригинала при загрузке (время создания в ОС
//               браузер не отдаёт — не подделываем). Только в карточке файла.
// Оба — мс, НЕИЗМЕНЯЕМЫ после create (как kind/blob), едут в create-опе.
// Старые клиенты лишние поля опа игнорируют (mkNode позиционный), старые опы
// без полей дают узел без даты — показываем пусто, не выдумываем.
export function validTime(v) {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

// Только валидные поля — у опа без дат форма прежняя (совместимость и тесты).
export function timeFields({ addedAt, modifiedAt } = {}) {
	const out = {};
	const a = validTime(addedAt);
	if (a !== null) out.addedAt = a;
	const m = validTime(modifiedAt);
	if (m !== null) out.modifiedAt = m;
	return out;
}

// Тот же элемент в другом месте (перенос в долю/из доли, снимок доли, sync доли).
export function carriedTimes(nodeOrOp) {
	return timeFields({ addedAt: nodeOrOp?.addedAt, modifiedAt: nodeOrOp?.modifiedAt });
}

// Новый элемент «у меня» (копия, «сохранить себе»): добавлен сейчас, оригинал — тот же.
export function copiedTimes(nodeOrOp, now = Date.now()) {
	return timeFields({ addedAt: now, modifiedAt: nodeOrOp?.modifiedAt });
}
