// Время рядом с сообщением. Числа берём из локальной зоны ОС (getHours/getDate),
// а не из зоны ICU, которой пользуется toLocale*(без timeZone).
// На Android WebView ICU совпадает с часами телефона. В десктопном Chrome зона
// ICU иногда отстаёт от системной на много часов: пузырь показывал ~−9 ч,
// хотя часы macOS и телефон (Europe/Moscow) были верными. Формат локали
// (порядок даты, AM/PM, нули) сохраняем: локальные компоненты подсовываем
// Intl как метку UTC, и зона ICU сдвинуть их уже не может.

function wallAsUtc(ms) {
	const d = new Date(ms);
	if (Number.isNaN(d.getTime())) return null;
	return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()));
}

export function formatInLocalZone(ms, locale, options = {}) {
	if (!Number.isFinite(ms)) return "";
	const wall = wallAsUtc(ms);
	if (!wall) return "";
	const opts = { ...options, timeZone: "UTC" };
	const hasTime = Boolean(options.hour || options.minute || options.second || options.timeStyle);
	const hasDate = Boolean(options.day || options.month || options.year || options.weekday || options.dateStyle);
	if (hasTime && !hasDate) return wall.toLocaleTimeString(locale, opts);
	if (hasDate && !hasTime) return wall.toLocaleDateString(locale, opts);
	return wall.toLocaleString(locale, opts);
}
