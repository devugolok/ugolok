// CONTRACTS.md §DISCOVERY, T8 — БЕЗ зависимостей от браузерного API: этот файл
// импортируется и клиентом (refreshDiscoveryProfiles/VisibilitySection), и
// серверным write-policy плагином strfry (Node, server/strfry/whitelist-plugin.mjs).
// Полная таблица TR39 не нужна: словарь модерации короткий. Складываем
// латинские и греческие двойники в кириллицу и выкидываем всё, что не буква,
// чтобы разрядка, точки и «пидoр» с латинской o не проходили мимо.

const HOMOGLYPHS = new Map([
	["a", "а"], ["e", "е"], ["o", "о"], ["p", "р"], ["c", "с"], ["x", "х"], ["y", "у"],
	["i", "і"], ["k", "к"], ["m", "м"], ["t", "т"], ["h", "н"],
	["0", "о"], ["1", "і"], ["3", "е"],
	["α", "а"], ["ο", "о"], ["ε", "е"], ["ρ", "р"], ["ι", "і"], ["κ", "к"], ["ν", "н"],
]);

export function normalize(text) {
	if (typeof text !== "string") return "";

	let result = text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
	result = Array.from(result, (ch) => HOMOGLYPHS.get(ch) ?? ch).join("");
	// Пробелы, точки, дефисы и прочая не-буква. Разрядка «п и д о р» и
	// «п.и.д.о.р» сходятся к тем же буквам, что и слово в словаре.
	return result.replace(/[^\p{L}]/gu, "");
}

export function findMatches(text, dictionary) {
	const normalizedText = normalize(text);
	const matches = [];

	for (const term of dictionary) {
		const normalizedTerm = normalize(term);
		if (!normalizedTerm) continue;

		let index = normalizedText.indexOf(normalizedTerm);
		while (index !== -1) {
			matches.push({ term, index });
			index = normalizedText.indexOf(normalizedTerm, index + 1);
		}
	}

	return matches;
}

export function isClean(text, dictionary) {
	return findMatches(text, dictionary).length === 0;
}
