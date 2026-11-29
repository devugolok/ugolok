import { test } from "node:test";
import assert from "node:assert/strict";
import { pickCheckIndices, checkWordsMatch } from "../src/ui/screens/unlock/check-words.js";

const PHRASE = "leader monkey parrot ring guide accident before fence cannon height naive bean";

test("pickCheckIndices: три разных индекса из 0..11 по возрастанию, повторы случайных отбрасываются", () => {
	const seq = [7, 7, 2, 2, 11];
	let i = 0;
	assert.deepEqual(pickCheckIndices(12, 3, () => seq[i++]), [2, 7, 11]);
	for (let n = 0; n < 200; n++) {
		const got = pickCheckIndices();
		assert.equal(got.length, 3);
		assert.equal(new Set(got).size, 3);
		assert.ok(got.every((x) => Number.isInteger(x) && x >= 0 && x < 12));
		assert.deepEqual(got, [...got].sort((a, b) => a - b));
	}
});

test("pickCheckIndices: просят больше слов, чем есть, — не зависает", () => {
	let i = 0;
	assert.deepEqual(pickCheckIndices(2, 5, () => i++ % 2), [0, 1]);
});

test("checkWordsMatch: совпадение без учёта регистра и пробелов по краям", () => {
	assert.equal(checkWordsMatch(PHRASE, [0, 5, 11], ["leader", " ACCIDENT ", "Bean"]), true);
	assert.equal(checkWordsMatch(`  ${PHRASE.replace(/ /g, "   ")}\n`, [1], ["monkey"]), true);
});

test("checkWordsMatch: чужое слово, пустой ответ, чужая позиция и пустой набор — не совпадение", () => {
	assert.equal(checkWordsMatch(PHRASE, [0, 5], ["leader", "fence"]), false);
	assert.equal(checkWordsMatch(PHRASE, [0, 5], ["leader", ""]), false);
	assert.equal(checkWordsMatch(PHRASE, [0], []), false);
	assert.equal(checkWordsMatch(PHRASE, [], []), false);
});
