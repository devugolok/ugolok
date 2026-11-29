import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("медиа-оверлей: Escape в фазе перехвата, дальше не уходит", () => {
	const src = readFileSync(new URL("../src/ui/components/media/media-overlay.jsx", import.meta.url), "utf8");
	assert.match(src, /window\.addEventListener\("keydown", handleKeyDown, true\)/);
	assert.match(src, /window\.removeEventListener\("keydown", handleKeyDown, true\)/);
	assert.match(src, /if \(e\.key === "Escape"\) \{\s*\/\/[^\n]*\n(\s*\/\/[^\n]*\n)*\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);\s*handleClose\(\);/);
});

test("медиа-оверлей: viewport ниже хрома (кнопка «Закрыть» не перекрыта)", () => {
	const css = readFileSync(new URL("../src/styles/screens/media.css", import.meta.url), "utf8");
	assert.match(css, /\.media-overlay-viewport \{\s*position: absolute;\s*inset: 0;\s*z-index: calc\(var\(--z-raised\) - 1\);/);
	assert.match(css, /\.media-overlay-top,\s*\.media-overlay-bottom \{[^}]*z-index: calc\(var\(--z-raised\) \+ 1\);/);
});
