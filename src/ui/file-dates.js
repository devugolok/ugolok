// Даты элементов «Файлов» для показа и сортировки (см. domain/files/node-times.js).
import { validTime } from "../domain/files/node-times.js";

// «Добавлен»: addedAt узла; у старых файлов — лучшая честная отметка, что уже есть
// (журнал загрузок по дайджесту). Нет ни того, ни другого — null, не выдумываем.
export function entryAddedAt(entry, uploadedAtByHash) {
	const a = validTime(entry?.addedAt);
	if (a !== null) return a;
	if (entry?.kind === "file" && entry.blob) {
		const u = validTime(uploadedAtByHash?.get?.(entry.blob));
		if (u !== null) return u;
	}
	return null;
}

// «Изменён (оригинал)» — только File.lastModified, принесённый при загрузке.
export function entryModifiedAt(entry) {
	return entry?.kind === "file" ? validTime(entry.modifiedAt) : null;
}

// Для сортировки по «Добавлен» — у записи поле addedAt уже разрешено (с фолбэком).
export function withResolvedAddedAt(entries, uploadedAtByHash) {
	return entries.map((e) => {
		const at = entryAddedAt(e, uploadedAtByHash);
		return at === e.addedAt ? e : { ...e, addedAt: at };
	});
}
