// Проверка стилей для ci-check (src/styles/REGLAMENT.md):
//  1. stylelint: ошибки (цвета, z-index, !important) — провал;
//  2. храповик: предупреждений по правилу не больше, чем в
//     scripts/css-lint-baseline.json (меньше — подсказка опустить порог;
//     node scripts/css-lint-check.mjs --update записывает текущие числа);
//  3. мёртвые классы (scripts/css-atlas/dead-classes.mjs) — кроме API
//     minimal.css — провал;
//  4. в src/styles/index.css каждый файл, кроме шрифтов и minimal.css,
//     подключён в слой (layer(...)) — правило вне слоя перебило бы всё.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import stylelint from "stylelint";

const BASE = "scripts/css-lint-baseline.json";
const UPDATE = process.argv.includes("--update");
const KEEP = new Set(["text-center", "text-end", "dropcap", "columns", "over", "ratio"]);
let fail = false;
const bad = (m) => (console.error("✗ " + m), (fail = true));

const { results } = await stylelint.lint({ files: "src/styles/**/*.css" });
const counts = {};
for (const r of results)
	for (const w of r.warnings) {
		if (w.severity === "error") bad(`${r.source.replace(process.cwd() + "/", "")}:${w.line} ${w.text}`);
		else counts[w.rule] = (counts[w.rule] || 0) + 1;
	}
const base = fs.existsSync(BASE) ? JSON.parse(fs.readFileSync(BASE, "utf8")) : {};
if (UPDATE) {
	fs.writeFileSync(BASE, JSON.stringify(counts, null, "\t") + "\n");
	console.log("порог записан:", counts);
} else {
	for (const [rule, n] of Object.entries(counts)) {
		const max = base[rule] ?? 0;
		if (n > max) bad(`${rule}: ${n} нарушений, порог ${max} — новое нарушение (stylelint "src/styles/**/*.css")`);
		else if (n < max) console.log(`↓ ${rule}: ${n} < порога ${max} — опустите порог: node scripts/css-lint-check.mjs --update`);
	}
}

const dead = JSON.parse(execFileSync("node", ["scripts/css-atlas/dead-classes.mjs", "--json"], { encoding: "utf8" })).filter((c) => !KEEP.has(c));
if (dead.length) bad(`мёртвые классы (объявлены, но нигде не используются): ${dead.join(" ")} — удалить: node scripts/css-atlas/remove-dead.mjs`);

for (const line of fs.readFileSync("src/styles/index.css", "utf8").split("\n")) {
	const m = line.match(/^@import\s+"([^"]+)"(.*);/);
	if (m && !/fonts\.css|minimal\.css/.test(m[1]) && !/layer\(/.test(m[2])) bad(`${m[1]} подключён вне слоя`);
}
if (fail) process.exit(1);
console.log("стили: ок");
