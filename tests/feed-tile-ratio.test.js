import { test } from "node:test";
import assert from "node:assert/strict";
import { feedTileRatio, TILE_RATIO_MIN, TILE_RATIO_MAX } from "../src/ui/feed-tile-ratio.js";

test("обычные пропорции — настоящие, картинка целиком (cover без обрезки)", () => {
	assert.deepEqual(feedTileRatio(1600, 1200), { ratio: 4 / 3, fit: "cover" });
	assert.deepEqual(feedTileRatio(1080, 1350), { ratio: 0.8, fit: "cover" });
});

test("слишком высокая (1:10) — граница 4:5 и вписать целиком", () => {
	assert.deepEqual(feedTileRatio(300, 3000), { ratio: TILE_RATIO_MIN, fit: "contain" });
});

test("слишком широкая панорама — граница 1.91:1 и вписать целиком", () => {
	assert.deepEqual(feedTileRatio(4000, 800), { ratio: TILE_RATIO_MAX, fit: "contain" });
});

test("размеры неизвестны — квадрат", () => {
	assert.deepEqual(feedTileRatio(undefined, 100), { ratio: 1, fit: "cover" });
	assert.deepEqual(feedTileRatio(0, 0), { ratio: 1, fit: "cover" });
});
