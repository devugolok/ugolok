// Исходник транспорта для тестов, которые проверяют текст кода. После разбиения
// transport.js (transport-decomposition.md) код живёт в src/ui/signals/transport/ —
// тесты читают фасад и все файлы папки вместе и ищут функцию по имени, а не по соседям в файле.
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TRANSPORT_FACADE = join(root, "src/ui/signals/transport.js");
export const TRANSPORT_DIR = join(root, "src/ui/signals/transport");

function walk(dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	for (const name of readdirSync(dir).sort()) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...walk(p));
		else if (name.endsWith(".js")) out.push(p);
	}
	return out;
}

export function transportFiles() {
	return [TRANSPORT_FACADE, ...walk(TRANSPORT_DIR)];
}

export function transportFileRel(p) {
	return relative(root, p);
}

// Весь код транспорта одной строкой (файлы разделены пустой строкой).
export function readTransportSource() {
	return transportFiles()
		.map((p) => readFileSync(p, "utf8"))
		.join("\n\n");
}

// Тело функции верхнего уровня: от «function name(» до первой строки «}» без отступа.
export function transportFunctionSource(name) {
	const re = new RegExp(`^(export )?(async )?function\\*? ${name}\\(`, "m");
	for (const p of transportFiles()) {
		const src = readFileSync(p, "utf8");
		const m = re.exec(src);
		if (!m) continue;
		const end = src.indexOf("\n}\n", m.index);
		return src.slice(m.index, end < 0 ? undefined : end + 2);
	}
	throw new Error(`функция ${name} не найдена в transport.js и src/ui/signals/transport/`);
}
