// Исходник экрана для тестов, которые проверяют текст кода. Крупные экраны разложены по папкам
// (src/ui/screens/<имя>/index.jsx и соседние файлы, frontend-guide.md) — тест читает всю папку
// разом, поэтому перенос куска кода между файлами экрана такие проверки не ломает.
// Экран, ещё не разложенный по папке, читается из src/ui/screens/<имя>.jsx.
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SCREENS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src/ui/screens");

function walk(dir) {
	const out = [];
	for (const name of readdirSync(dir).sort()) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...walk(p));
		else if (/\.(js|jsx)$/.test(name)) out.push(p);
	}
	return out;
}

export function screenSource(name) {
	const dir = join(SCREENS, name);
	if (existsSync(dir) && statSync(dir).isDirectory()) return walk(dir).map((p) => readFileSync(p, "utf8")).join("\n");
	return readFileSync(join(SCREENS, `${name}.jsx`), "utf8");
}
