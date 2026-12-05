import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/ui/components/media/video-player.jsx", import.meta.url), "utf8");

test("needsReload: только элемент с MediaError требует перезагрузки", async () => {
	// функция чистая — проверяем её текст, jsx без сборки не импортируется
	assert.match(src, /export function needsReload\(el\) \{\s*return Boolean\(el && el\.error\);\s*\}/);
	const needsReload = new Function("el", "return Boolean(el && el.error);");
	assert.equal(needsReload(null), false);
	assert.equal(needsReload({ error: null }), false);
	assert.equal(needsReload({ error: { code: 2 } }), true);
});

test("Play после ошибки: el.load() перед play(), ошибка сброшена", () => {
	assert.match(src, /if \(playing\) \{\s*if \(needsReload\(el\)\) \{\s*clearNetworkErrorTimer\(\);\s*setError\(""\);\s*suppressPauseToggleRef\.current = true;\s*el\.load\(\);\s*\}\s*el\.play\(\)/);
});

test("плашка ошибки с кнопкой «Повторить»; тап по кадру в ошибке — повтор", () => {
	assert.match(src, /onClick=\{retryLoad\}>\s*\{t\("attachment\.retry"\)\}/);
	assert.match(src, /needsReload\(videoRef\.current\) \? retryLoad\(\) : onToggle\(\)/);
});

test("pause до первого кадра не считается паузой человека", () => {
	assert.match(src, /if \(!startedRef\.current\) return;/);
	assert.match(src, /startedRef\.current = true;/);
});

test("повтор без src перезапускает acquireMediaUrl", () => {
	assert.match(src, /setRetryNonce\(\(n\) => n \+ 1\)/);
	assert.match(src, /\}, \[mediaRef\.digest, retryNonce\]\);/);
});
