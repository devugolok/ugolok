// Поимённое сравнение вычисленных стилей двух прогонов атласа.
// node scripts/css-atlas/styles-diff.mjs <до> <после> [--all]
// Сводка по «классу элемента + свойству + было → стало» со списком кадров:
// задуманную перемену видно одной строкой, случайную — отдельной.
// Размеры (width/height) печатаются только с --all: они шумят от любой
// перемены соседей.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./lib.mjs";

const ALL = process.argv.includes("--all");
const [a, b] = process.argv.slice(2).filter((x) => !x.startsWith("--"));
if (!a || !b) throw new Error("node scripts/css-atlas/styles-diff.mjs <до> <после>");
const dir = (r) => path.join(ROOT, "runs", r, "styles");
const SIZE = new Set(["width", "height"]);
const agg = new Map();
const roles = new Map();
let missing = 0;
for (const f of fs.readdirSync(dir(b)).sort()) {
	if (!fs.existsSync(path.join(dir(a), f))) continue;
	const A = JSON.parse(fs.readFileSync(path.join(dir(a), f), "utf8"));
	const B = JSON.parse(fs.readFileSync(path.join(dir(b), f), "utf8"));
	const frame = f.replace(/\.json$/, "");
	for (const r of B.roles || []) roles.set(r.replace(/:\d+(?=  )/, ""), (roles.get(r.replace(/:\d+(?=  )/, "")) || new Set()).add(frame));
	// Пара — по положению в DOM (теги и номера), без классов: замена
	// класса ролью не должна терять элемент из сравнения.
	const pos = (k) => k.replace(/\.[^:>]+/g, "");
	const byPos = new Map(Object.entries(A.els).map(([k, v]) => [pos(k), v]));
	for (const [k, vb] of Object.entries(B.els)) {
		const va = byPos.get(pos(k));
		if (!va) {
			missing++;
			continue;
		}
		const last = k.split(">").pop().replace(/:\d+$/, "");
		B.props.forEach((p, i) => {
			if (va[i] === vb[i] || (!ALL && SIZE.has(p))) return;
			const id = `${last}  ${p}: ${va[i]} → ${vb[i]}`;
			const e = agg.get(id) || { n: 0, frames: new Set() };
			e.n++;
			e.frames.add(frame);
			agg.set(id, e);
		});
	}
}
const rows = [...agg].sort((x, y) => x[0].localeCompare(y[0]));
console.log(`перемен: ${rows.length}; элементов без пары: ${missing}`);
for (const [id, e] of rows) console.log(`${id}   ×${e.n} [${[...e.frames].slice(0, 3).join(", ")}${e.frames.size > 3 ? ` +${e.frames.size - 3}` : ""}]`);
if (roles.size) {
	console.log(`\nроль перебита (${roles.size}):`);
	for (const [r, fr] of roles) console.log(`  ${r}   [${[...fr].slice(0, 3).join(", ")}${fr.size > 3 ? ` +${fr.size - 3}` : ""}]`);
}
