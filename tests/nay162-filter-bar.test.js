import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// NAY-162. На узком экране полосу срезов делали position:static и
// обнуляли боковые поля. Она уезжала с лентой, а по бокам оставался
// белый фон скроллера. Шапка чата живёт вне скроллера, полоса липнет
// к его верху и выходит на поля .content-wrapper.
test("NAY-162: полоса срезов липкая и на всю ширину ленты", () => {
	const css = readFileSync(new URL("../src/styles/screens/files.css", import.meta.url), "utf8");
	const start = css.indexOf(".attachment-slices-bar {");
	assert.notEqual(start, -1);
	const rule = css.slice(start, css.indexOf("}", start));
	assert.match(rule, /position:\s*sticky/);
	assert.match(rule, /calc\(-1 \* var\(--wrap-pi/);
	assert.doesNotMatch(css, /\.attachment-slices-bar\s*\{[^}]*position:\s*static/);
	assert.doesNotMatch(css, /\.attachment-slices-bar\s*\{[^}]*margin-inline:\s*0/);
});
