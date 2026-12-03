// «Меня видят до …»: срок видимости бывает и завтра (до 24 ч), а одно «05:26»
// читалось как «сегодня» (живой тест 2026-10-21). Сегодня — только время, иначе —
// дата + время по локали интерфейса («22 окт., 05:26» / «Oct 22, 05:26»).
export function formatUntil(ms, locale, now = Date.now()) {
	const d = new Date(ms);
	const n = new Date(now);
	const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
	const time = { hour: "2-digit", minute: "2-digit" };
	if (sameDay) return d.toLocaleTimeString(locale, time);
	const sameYear = d.getFullYear() === n.getFullYear();
	return d.toLocaleString(locale, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }), ...time });
}

// Дата в списках «Файлов» и в карточке файла: сегодня — время, в этом году — день и
// месяц, раньше — с годом.
export function formatFileDate(ms, locale, now = Date.now()) {
	if (!Number.isFinite(ms)) return "";
	const d = new Date(ms);
	const n = new Date(now);
	if (d.toDateString() === n.toDateString()) return d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
	return d.toLocaleDateString(locale, { day: "numeric", month: "short", ...(d.getFullYear() === n.getFullYear() ? {} : { year: "numeric" }) });
}

// Полная дата для карточки файла: «21 октября 2026 г., 08:55» / «October 21, 2026 at 08:55».
export function formatFullDate(ms, locale) {
	if (!Number.isFinite(ms)) return "";
	return new Date(ms).toLocaleString(locale, { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
}
