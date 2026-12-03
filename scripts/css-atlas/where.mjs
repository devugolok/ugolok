// Где живёт класс: места в JSX/JS (строковые литералы) и правила в CSS.
// node scripts/css-atlas/where.mjs <класс> [<класс>…] [--short]
// --short — только счётчики: «класс  jsx=N css=M».
import fs from "node:fs";
import path from "node:path";
import postcss from "postcss";

const SHORT = process.argv.includes("--short");
const names = process.argv.slice(2).filter((x) => !x.startsWith("--"));
const files = [];
(function walk(d) {
	for (const f of fs.readdirSync(d)) {
		const p = path.join(d, f);
		if (fs.statSync(p).isDirectory()) walk(p);
		else if (/\.(jsx?|mjs|css)$/.test(f)) files.push(p);
	}
})("src");
const css = files.filter((f) => f.endsWith(".css")).map((f) => [f, postcss.parse(fs.readFileSync(f, "utf8"))]);
const js = files.filter((f) => !f.endsWith(".css")).map((f) => [f, fs.readFileSync(f, "utf8").split("\n")]);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
for (const name of names) {
	const inJs = new RegExp(`(^|[^\\w-])${esc(name)}(?![\\w-])`);
	const inCss = new RegExp(`\\.${esc(name)}(?![\\w-])`);
	const hits = [];
	for (const [f, lines] of js) lines.forEach((l, i) => inJs.test(l) && /["'`]/.test(l) && hits.push(`${f}:${i + 1}: ${l.trim().slice(0, 150)}`));
	const rules = [];
	for (const [f, root] of css)
		root.walkRules((r) => {
			if (!inCss.test(r.selector)) return;
			const at = r.parent.type === "atrule" ? `@${r.parent.name} ${r.parent.params.slice(0, 30)} ` : "";
			const decls = r.nodes.filter((n) => n.type === "decl").map((d) => `${d.prop}: ${d.value}`);
			rules.push(`${path.basename(f)}:${r.source.start.line}: ${at}${r.selector.replace(/\s+/g, " ")} { ${decls.join("; ").slice(0, 220)} }`);
		});
	if (SHORT) {
		console.log(`${name.padEnd(32)} jsx=${hits.length} css=${rules.length}`);
		continue;
	}
	console.log(`\n=== ${name}: jsx ${hits.length}, css ${rules.length}`);
	for (const h of hits) console.log("  " + h);
	for (const r of rules) console.log("  " + r);
}
