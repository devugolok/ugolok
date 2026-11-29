// Мёртвые классы: объявлены в CSS, но не встречаются в коде ни целиком
// (в строке), ни как префикс динамической сборки (`x-${…}`, "x-" + …).
// node scripts/css-atlas/dead-classes.mjs [--json]
import fs from "node:fs";
import path from "node:path";
import postcss from "postcss";

// Все стили: минимальный каркас, компоненты, экраны.
const CSS = [];
(function walkCss(d) {
	for (const f of fs.readdirSync(d)) {
		const p = path.join(d, f);
		if (fs.statSync(p).isDirectory()) walkCss(p);
		else if (f.endsWith(".css")) CSS.push(p);
	}
})("src/styles");
const files = [];
(function walk(d) {
	for (const f of fs.readdirSync(d)) {
		const p = path.join(d, f);
		if (fs.statSync(p).isDirectory()) walk(p);
		else if (/\.(jsx?|mjs|html|md)$/.test(f)) files.push(p);
	}
})("src");
for (const extra of ["index.html"]) if (fs.existsSync(extra)) files.push(extra);
const code = files.map((f) => fs.readFileSync(f, "utf8")).join("\n");

// Слова только из строковых литералов: в них живут все class="…" и
// шаблоны `x-${…}`. Слово из кода вне строк (переменная, свойство) классом
// не считается — иначе класс .ident «оживал» от слова в комментарии.
const words = new Set();
for (const m of code.matchAll(/(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g)) for (const w of m[2].matchAll(/[A-Za-z][\w-]*/g)) words.add(w[0]);
// Префиксы динамической сборки: `abc-${`, "abc-" +, 'abc__' +
const prefixes = new Set();
for (const m of code.matchAll(/([A-Za-z][\w-]*?(?:-|__|--))(?:\$\{|["'`]\s*\+)/g)) prefixes.add(m[1]);

const classes = new Map();
for (const file of CSS) {
	postcss.parse(fs.readFileSync(file, "utf8")).walkRules((r) => {
		for (const m of r.selector.matchAll(/\.([A-Za-z][\w-]*)/g)) if (!classes.has(m[1])) classes.set(m[1], file);
	});
}
// Классы чужих библиотек и выставляемые не из нашего кода.
const EXTERNAL = /^(ProseMirror|is-|has-)/;
const dead = [];
for (const [c, file] of classes) {
	if (EXTERNAL.test(c) || words.has(c)) continue;
	if ([...prefixes].some((p) => c.startsWith(p))) continue;
	dead.push(c);
}
if (process.argv.includes("--json")) console.log(JSON.stringify(dead));
else console.log(`классов: ${classes.size}, мёртвых: ${dead.length}\n${dead.join(" ")}`);
