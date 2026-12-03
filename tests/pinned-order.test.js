import { test } from "node:test";
import assert from "node:assert/strict";
import { sortPinnedFirst } from "../src/ui/pinned-order.js";

test("избранное выше остальных, внутри группы остаётся прежний порядок", () => {
	const items = [
		{ id: "a", at: 1 },
		{ id: "b", at: 5 },
		{ id: "c", at: 3 },
		{ id: "d", at: 4 },
	];
	const sorted = sortPinnedFirst(
		items,
		["c", "a"],
		(item) => item.id,
		(x, y) => y.at - x.at,
	);
	assert.deepEqual(
		sorted.map((item) => item.id),
		["c", "a", "b", "d"],
	);
});
