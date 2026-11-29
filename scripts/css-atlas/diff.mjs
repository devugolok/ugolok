// Сравнение двух прогонов атласа попиксельно.
// node scripts/css-atlas/diff.mjs <до> <после>   → atlas/runs/<после>.diff/*.png
// Печатает кадры с расхождением (доля пикселей), картинки разницы кладёт
// рядом: красное — изменилось. Пустой список = атлас совпал.
// --side: вместо голой разницы — склейка «до | после | разница» в одном файле.
import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import { ROOT } from "./lib.mjs";

const SIDE = process.argv.includes("--side");
const [a, b] = process.argv.slice(2).filter((x) => !x.startsWith("--"));
if (!a || !b) throw new Error("node scripts/css-atlas/diff.mjs <до> <после>");
const A = path.join(ROOT, "runs", a);
const B = path.join(ROOT, "runs", b);
const D = path.join(ROOT, "runs", b + ".diff");
fs.rmSync(D, { recursive: true, force: true });
fs.mkdirSync(D, { recursive: true });

const rows = [];
const names = [...new Set([...fs.readdirSync(A), ...fs.readdirSync(B)])].filter((n) => n.endsWith(".png")).sort();
for (const n of names) {
	if (!fs.existsSync(path.join(A, n)) || !fs.existsSync(path.join(B, n))) {
		rows.push([n, "нет в одном из прогонов"]);
		continue;
	}
	const x = PNG.sync.read(fs.readFileSync(path.join(A, n)));
	const y = PNG.sync.read(fs.readFileSync(path.join(B, n)));
	if (x.width !== y.width || x.height !== y.height) {
		rows.push([n, `размер ${x.width}×${x.height} → ${y.width}×${y.height}`]);
		continue;
	}
	const out = new PNG({ width: x.width, height: x.height });
	const px = pixelmatch(x.data, y.data, out.data, x.width, x.height, { threshold: 0.1 });
	if (px > 0) {
		let img = out;
		if (SIDE) {
			const gap = 12;
			img = new PNG({ width: x.width * 3 + gap * 2, height: x.height });
			img.data.fill(255);
			PNG.bitblt(x, img, 0, 0, x.width, x.height, 0, 0);
			PNG.bitblt(y, img, 0, 0, x.width, x.height, x.width + gap, 0);
			PNG.bitblt(out, img, 0, 0, x.width, x.height, (x.width + gap) * 2, 0);
		}
		fs.writeFileSync(path.join(D, n), PNG.sync.write(img));
		rows.push([n, `${((px / (x.width * x.height)) * 100).toFixed(2)}% (${px} пикс.)`]);
	}
}
console.log(`кадров: ${names.length}, с расхождением: ${rows.length}`);
for (const [n, v] of rows) console.log("  " + n.padEnd(44) + v);
