// att-save.css: кнопка сохранения в углу картинки прячется ТОЛЬКО на устройствах с наведением
// и проявляется по :hover и :focus-within (клавиатура); на сенсорных — видна всегда.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles/components/att-save.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const index = readFileSync(new URL("../src/styles/index.css", import.meta.url), "utf8");

test("att-save.css подключён в слой components", () => {
	assert.match(index, /@import "\.\/components\/att-save\.css" layer\(components\);/);
});

test("opacity:0 только внутри @media (hover: hover) and (pointer: fine)", () => {
	const mq = css.indexOf("@media (hover: hover) and (pointer: fine)");
	assert.ok(mq > 0);
	const outside = css.slice(0, mq);
	assert.doesNotMatch(outside, /opacity:\s*0\s*;/);
	const inside = css.slice(mq);
	assert.match(inside, /opacity:\s*0;/);
	assert.match(inside, /\.att-save:hover/);
	assert.match(inside, /\.att-save:focus-within/);
	// Скрытие слабее показа: иначе (0,2,0 против 0,1,0) кнопка не проявится по наведению.
	assert.match(inside, /:where\(\.att-save__btn:not\(\[aria-busy="true"\]\)\)\s*\{\s*opacity:\s*0;/);
	assert.match(inside, /:where\(\.att-save:hover, \.att-save:focus-within\) \.att-save__btn\s*\{\s*opacity:\s*1;/);
});

test("без цветовых литералов: только токены", () => {
	assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|\b(oklch|rgb|hsl)a?\(/i);
});
