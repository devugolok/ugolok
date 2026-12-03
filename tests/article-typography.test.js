// Типографика статьи (docs/typography.md): токены --article-* и поток «Stack».
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const css = read("../src/styles/components/article.css");
const tokens = read("../src/styles/minimal.css");
const index = read("../src/styles/index.css");
const channel = read("../src/styles/screens/channel.css");
const tok = (name) => tokens.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim();

test("article.css подключён в слой components", () => {
	assert.match(index, /@import "\.\/components\/article\.css" layer\(components\);/);
});

test("токены: интерлиньяж тела 1.5–1.6, заголовков 1.15–1.3, ширина 60–75ch", () => {
	const body = Number(tok("article-leading"));
	assert.ok(body >= 1.5 && body <= 1.6, String(body));
	const head = Number(tok("article-heading-leading"));
	assert.ok(head >= 1.15 && head <= 1.3, String(head));
	const measure = Number(tok("article-measure").replace("ch", ""));
	assert.ok(measure >= 60 && measure <= 75, String(measure));
});

test("ритм выводится из строки: flow = кегль × интерлиньяж; пункты < абзацы; над заголовком > под ним", () => {
	assert.equal(tok("article-flow"), "calc(var(--article-size) * var(--article-leading))");
	assert.match(tok("article-flow-item"), /^calc\(var\(--article-flow\) \/ [2-9]\)$/);
	const above = Number(tok("article-heading-above").match(/\* ([\d.]+)\)/)[1]);
	const below = 1 / Number(tok("article-heading-below").match(/\/ ([\d.]+)\)/)[1]);
	assert.ok(above > below, `${above} > ${below}`);
});

test("поток Stack: отступ только между соседями, у краёв ноль", () => {
	assert.match(css, /\.article > \* \{\s*margin-block: 0;/);
	assert.match(css, /\.article > \* \+ \* \{\s*margin-block-start: var\(--article-flow\);/);
	assert.match(css, /\.article li \+ li \{\s*margin-block-start: var\(--article-flow-item\);/);
	// Край — последним: перебивает правила заголовка той же специфичности.
	const edge = css.lastIndexOf(".article > :first-child");
	assert.ok(edge > css.lastIndexOf("--article-heading-above"));
});

test("только токены: ни цветов, ни сырых px/em в отступах", () => {
	assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|\b(oklch|rgb|hsl)a?\(/i);
	assert.doesNotMatch(css, /margin[^;]*\d(px|em|rem)/);
});

test("редактор больше не держит своих отступов абзацев — их задаёт .article", () => {
	assert.doesNotMatch(channel, /\.post-editor \.ProseMirror p \+ p/);
	assert.doesNotMatch(channel, /\.post-editor \.ProseMirror li > p/);
});
