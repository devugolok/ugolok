import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/ui/components/mounts-view.jsx", import.meta.url), "utf8");

test("общая папка открывает модалку до обхода соседей", () => {
	const openAt = src.indexOf("openMedia({ refs: [mediaRef], position: 0 })");
	const loopAt = src.indexOf("for (const node of items)");
	const extendAt = src.indexOf("extendMediaPlaylist(refs)");
	assert.ok(openAt > 0);
	assert.ok(loopAt > openAt);
	assert.ok(extendAt > loopAt);
});
