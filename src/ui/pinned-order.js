// Избранное поднимает строку наверх списка и сохраняет прежний порядок
// внутри обеих групп (время чата, дата канала). idOf — как достать id.
export function sortPinnedFirst(items, pinnedIds, idOf = (item) => item, compareRest = () => 0) {
	const pinned = new Set(pinnedIds);
	return [...items].sort((a, b) => {
		const ap = pinned.has(idOf(a));
		const bp = pinned.has(idOf(b));
		if (ap !== bp) return ap ? -1 : 1;
		return compareRest(a, b);
	});
}
