// Домашняя страница после входа (NAY-108). Журнал в список не входит:
// он остаётся за колокольчиком. В настройках хранится строка homePlace.

export const HOME_PLACES = ["chat", "channels", "subscriptions", "storage", "discovery"];

export function normalizeHomePlace(value) {
	return HOME_PLACES.includes(value) ? value : "chat";
}

export function placeForHome(kind) {
	const home = normalizeHomePlace(kind);
	return home === "chat" ? { kind: "chat" } : { kind: home };
}

// Корень раздела. Список чатов — kind chat без id. Список своих каналов —
// kind channels (открытый канал — kind channel, это уже не корень).
export function isHomePlace(current, kind) {
	const home = normalizeHomePlace(kind);
	if (!current || current.kind !== home) return false;
	if (home === "chat") return current.id == null;
	return true;
}

// Пустые подписки не оставляем домашними: пункта в оболочке больше нет.
// Свои каналы, файлы, «кто здесь» и чаты пустыми не считаем — экран всё
// равно рабочий (создать канал, загрузить файл, увидеть поиск людей).
export function effectiveHomeKind(saved, { subscriptionsEmpty = false } = {}) {
	const kind = normalizeHomePlace(saved);
	if (kind === "subscriptions" && subscriptionsEmpty) return "chat";
	return kind;
}
