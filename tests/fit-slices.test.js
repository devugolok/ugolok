import { test } from "node:test";
import assert from "node:assert/strict";
import { fitSliceCount } from "../src/ui/components/media/fit-slices.js";

test("fitSliceCount: все чипы влезают — «Ещё» не резервируется", () => {
	assert.equal(fitSliceCount([10, 10, 10], 40, { gap: 2, moreWidth: 20 }), 3);
});

test("fitSliceCount: хвост уходит в «Ещё», критерий — сумма ширин", () => {
	assert.equal(fitSliceCount([20, 20, 20], 50, { gap: 4, moreWidth: 16 }), 1);
	assert.equal(fitSliceCount([12, 12, 12, 12], 40, { gap: 4, moreWidth: 16 }), 1);
});

test("fitSliceCount: первый чип вместе с «Ещё» не влезает — в строке только «Ещё»", () => {
	assert.equal(fitSliceCount([30, 30], 40, { gap: 4, moreWidth: 20 }), 0);
});

test("fitSliceCount: пусто или нулевая ширина", () => {
	assert.equal(fitSliceCount([], 100), 0);
	assert.equal(fitSliceCount([10], 0), 0);
	assert.equal(fitSliceCount([10], -5), 0);
});
