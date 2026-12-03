// NAY-47: после vite-plugin-singlefile огромный <script type="module"> и <style>
// оказываются в <head>, а H1/boot-intro — в самом конце <body> (~3,9 МБ).
// Агенты читают первые ~100k символов и не видят описания. Переносим инлайн
// модуль и большой CSS сразу после блока #app с boot-intro — singlefile не трогаем.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MODULE_SCRIPT_RE = /<script type="module"[^>]*>[\s\S]*?<\/script>/;
// Vite/singlefile кладёт бандл CSS одним <style> без атрибутов (или с crossorigin-подобным).
// В head ещё есть короткий style оболочки загрузки — его оставляем на месте.
const BUNDLE_STYLE_MIN = 2000;

/**
 * @param {string} html
 * @returns {{ html: string, movedScript: boolean, movedStyle: boolean, h1Offset: number }}
 */
export function moveBundlesAfterBootIntro(html) {
	let out = html;
	let movedScript = false;
	let movedStyle = false;

	const scriptMatch = out.match(MODULE_SCRIPT_RE);
	if (!scriptMatch) {
		return { html: out, movedScript, movedStyle, h1Offset: out.indexOf("<h1>") };
	}
	const scriptTag = scriptMatch[0];
	const scriptAt = scriptMatch.index;
	const bodyAt = out.indexOf("<body");
	// Переносим только если скрипт ещё в head (до <body>).
	if (bodyAt !== -1 && scriptAt < bodyAt) {
		out = out.slice(0, scriptAt) + out.slice(scriptAt + scriptTag.length);
		movedScript = true;
	} else {
		return { html: out, movedScript, movedStyle, h1Offset: out.indexOf("<h1>") };
	}

	// Большой CSS из head (бандл Vite). Короткий style оболочки загрузки не трогаем.
	const headEnd = out.indexOf("</head>");
	let styleTag = null;
	if (headEnd !== -1) {
		const head = out.slice(0, headEnd);
		const headStyleRe = /<style(?:\s[^>]*)?>[\s\S]*?<\/style>/g;
		for (const styleMatch of head.matchAll(headStyleRe)) {
			if (styleMatch[0].length > BUNDLE_STYLE_MIN) {
				styleTag = styleMatch[0];
				out = out.slice(0, styleMatch.index) + out.slice(styleMatch.index + styleTag.length);
				movedStyle = true;
				break;
			}
		}
	}

	// Вставить после </div> закрывающего #app — ищем id="app" и его парный конец
	// на верхнем уровне body (у boot-intro один корневой #app).
	const appOpen = out.indexOf('<div id="app">');
	if (appOpen === -1) {
		// Неожиданный шаблон — вернём скрипт перед </body>, чтобы не сломать загрузку.
		const closeBody = out.lastIndexOf("</body>");
		const insertAt = closeBody === -1 ? out.length : closeBody;
		const bundle = scriptTag + (styleTag ?? "");
		out = out.slice(0, insertAt) + bundle + out.slice(insertAt);
		return { html: out, movedScript, movedStyle, h1Offset: out.indexOf("<h1>") };
	}
	// Найти закрывающий </div> для #app: простой счётчик по div в хвосте body до следующего script/style/body-end.
	let i = appOpen + '<div id="app">'.length;
	let depth = 1;
	while (i < out.length && depth > 0) {
		const nextOpen = out.indexOf("<div", i);
		const nextClose = out.indexOf("</div>", i);
		if (nextClose === -1) break;
		if (nextOpen !== -1 && nextOpen < nextClose) {
			depth += 1;
			i = nextOpen + 4;
		} else {
			depth -= 1;
			i = nextClose + 6;
		}
	}
	const insertAt = i;
	const bundle = "\n\t\t" + scriptTag + (styleTag ? "\n\t\t" + styleTag : "") + "\n\t";
	out = out.slice(0, insertAt) + bundle + out.slice(insertAt);
	return { html: out, movedScript, movedStyle, h1Offset: out.indexOf("<h1>") };
}

export function rewriteIndexHtml(indexPath, { maxH1Offset = 20_000 } = {}) {
	const raw = readFileSync(indexPath, "utf8");
	const { html, movedScript, movedStyle, h1Offset } = moveBundlesAfterBootIntro(raw);
	if (html !== raw) writeFileSync(indexPath, html);
	return { movedScript, movedStyle, h1Offset, maxH1Offset, ok: h1Offset >= 0 && h1Offset <= maxH1Offset };
}

// CLI: node scripts/seo-early-intro.mjs dist/index.html
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const target = process.argv[2];
	if (!target) {
		console.error("usage: node scripts/seo-early-intro.mjs <index.html>");
		process.exit(2);
	}
	const result = rewriteIndexHtml(target);
	console.log(JSON.stringify(result));
	if (!result.ok) process.exit(1);
}
