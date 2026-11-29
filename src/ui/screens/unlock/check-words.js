// Проверка фразы при создании аккаунта: не «перепишите все 12», а три слова из разных мест.
const defaultRandomInt = (max) => {
	const buf = new Uint32Array(1);
	crypto.getRandomValues(buf);
	return buf[0] % max;
};

// -> три разных индекса из 0..total-1 по возрастанию (слово №3, №7, №11 в человеческой нумерации).
export function pickCheckIndices(total = 12, count = 3, randomInt = defaultRandomInt) {
	const chosen = new Set();
	while (chosen.size < Math.min(count, total)) chosen.add(randomInt(total));
	return [...chosen].sort((a, b) => a - b);
}

const norm = (s) => String(s ?? "").trim().toLowerCase();

// answers[i] — что ввели для слова indices[i].
export function checkWordsMatch(mnemonic, indices, answers) {
	const words = String(mnemonic).trim().split(/\s+/);
	return indices.length > 0 && indices.every((idx, i) => norm(answers[i]) !== "" && norm(answers[i]) === norm(words[idx]));
}
