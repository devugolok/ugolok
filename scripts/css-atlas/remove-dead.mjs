// Удаление мёртвых классов из стилей экранов (src/styles/screens): правило уходит, если все его
// селекторы ссылаются на мёртвый класс; из списка селекторов убираются
// только мёртвые. Комментарий уходит вместе с правилами, если описывал
// только их. Классы API minimal.css (KEEP) не трогаются.
// node scripts/css-atlas/remove-dead.mjs   (поиск — dead-classes.mjs)
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import postcss from "postcss";
const KEEP = new Set(["text-center", "text-end", "prose", "dropcap", "columns", "over", "ratio"]);
const dead = JSON.parse(execFileSync("node", ["scripts/css-atlas/dead-classes.mjs", "--json"], { encoding: "utf8" })).filter((c) => !KEEP.has(c));
if (dead.length === 0) {
	console.log("мёртвых классов нет");
	process.exit(0);
}
const re = new RegExp("\\.(" + dead.map((c) => c.replace(/[-]/g, "\\-")).join("|") + ")(?![\\w-])");
let removedRules = 0, trimmed = 0, removedComments = 0, emptied = 0;
for (const name of fs.readdirSync("src/styles/screens")) {
const file = "src/styles/screens/" + name;
const root = postcss.parse(fs.readFileSync(file, "utf8"));
const gone = new Set();
root.walkRules((r) => {
	if (r.parent.type === "atrule" && /keyframes/.test(r.parent.name)) return;
	const keep = r.selectors.filter((s) => !re.test(s));
	if (keep.length === r.selectors.length) return;
	if (keep.length === 0) { gone.add(r); removedRules++; }
	else { r.selectors = keep; trimmed++; }
});
// комментарий уходит, если всё между ним и следующим комментарием удалено
function sweep(container) {
	const nodes = container.nodes || [];
	for (let i = 0; i < nodes.length; i++) {
		if (nodes[i].type !== "comment") continue;
		let j = i + 1, any = false, all = true;
		while (j < nodes.length && nodes[j].type !== "comment") { any = true; if (!gone.has(nodes[j])) all = false; j++; }
		if (any && all) { gone.add(nodes[i]); removedComments++; }
	}
	for (const n of nodes) if (n.nodes) sweep(n);
}
sweep(root);
for (const n of gone) n.remove();
root.walkAtRules((a) => { if (a.nodes && a.nodes.filter((n) => n.type !== "comment").length === 0 && a.name !== "layer") { a.remove(); emptied++; } });
fs.writeFileSync(file, root.toString().replace(/\n{3,}/g, "\n\n").replace(/\\3c /g, "<"));
}
console.log({ dead: dead.length, removedRules, trimmed, removedComments, emptied });
