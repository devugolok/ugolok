// NIP-01: until включительный, реле отдаёт хранимое от новых к старым.
// limit — потолок одной страницы. Короткая страница — более старого нет.
// Полная — следующий until равен самому старому created_at этой страницы:
// граница приходит снова и отсекается по id (перекрытие, не дыра).
// Полная страница без единого нового id не двигает границу — шаг на секунду
// назад, иначе запрос зациклится. События ровно этой секунды сверх limit
// протокол не отдаёт: это потолок фильтра.

export const HISTORY_PAGE_SIZE = 500;

export function stepHistoryPage(events, { pageSize, seen, prevUntil } = {}) {
	const list = Array.isArray(events) ? events : [];
	const fresh = [];
	let oldest = Infinity;
	for (const event of list) {
		if (typeof event?.created_at === "number" && event.created_at < oldest) oldest = event.created_at;
		const id = event?.id;
		if (!id || seen.has(id)) continue;
		seen.add(id);
		fresh.push(event);
	}
	if (list.length < pageSize || oldest === Infinity) {
		return { fresh, done: true, nextUntil: null };
	}
	let nextUntil = oldest;
	if (fresh.length === 0 && (prevUntil === undefined || prevUntil === null || oldest >= prevUntil)) {
		nextUntil = oldest - 1;
	}
	if (!Number.isFinite(nextUntil) || nextUntil < 0) {
		return { fresh, done: true, nextUntil: null };
	}
	return { fresh, done: false, nextUntil };
}

// fetchPage(filter) -> events. Идёт назад, пока страница короче limit или не исчерпан maxPages.
// initialUntil — продолжение с прошлого раза (включительно). throwOnFirstError — первая
// страница обязана ответить (как прежний разовый catch-up); сбой дальше отдаёт то, что уже есть.
export async function pullHistoryPages(fetchPage, baseFilter, { pageSize = HISTORY_PAGE_SIZE, maxPages = 40, initialUntil, throwOnFirstError = false, onPage } = {}) {
	const seen = new Set();
	let until = initialUntil ?? undefined;
	let pages = 0;
	let count = 0;
	while (pages < maxPages) {
		const filter = { ...baseFilter, limit: pageSize };
		if (until !== undefined && until !== null) filter.until = until;
		let events;
		try {
			events = await fetchPage(filter);
		} catch (err) {
			if (pages === 0 && throwOnFirstError) throw err;
			return { exhausted: false, pages, count, until, error: err };
		}
		if (!Array.isArray(events)) events = [];
		pages += 1;
		const step = stepHistoryPage(events, { pageSize, seen, prevUntil: until });
		if (step.fresh.length > 0) {
			await onPage?.(step.fresh);
			count += step.fresh.length;
		}
		if (step.done) return { exhausted: true, pages, count, until };
		until = step.nextUntil;
	}
	return { exhausted: false, pages, count, until };
}
