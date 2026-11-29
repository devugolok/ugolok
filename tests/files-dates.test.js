import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { screenSource } from "./helpers/screen-source.js";

test("Files: дата загрузки из журнала загрузок — в списке, плитках и карточке файла", () => {
	const files = screenSource("files");
	// с 2026-10-21 — addedAt узла, журнал загрузок — запасной путь для старых файлов
	assert.match(files, /const at = entryAddedAt\(entry, uploadedAtByHash\.value\);/);
	assert.equal((files.match(/fileDateLabel\(entry\)\]/g) ?? []).length, 1); // плитки; таблица — своя колонка
	const info = readFileSync(new URL("../src/ui/components/file-info-dialog.jsx", import.meta.url), "utf8");
	assert.match(info, /entryAddedAt\(entry, uploadedAtByHash\.value\)/);
	const up = readFileSync(new URL("../src/ui/signals/uploads.js", import.meta.url), "utf8");
	assert.match(up, /uploadedAtByHash\.value = uploadDatesFrom\(await listUploads\(\)\)/);
});

test("uploadDatesFrom: хеш -> at, без отметки — пропуск", () => {
	// signals/uploads.js тянет transport — проверяем чистую функцию по тексту-копии логики
	const src = readFileSync(new URL("../src/ui/signals/uploads.js", import.meta.url), "utf8");
	const body = /export function uploadDatesFrom\(rows\) \{([\s\S]*?)\n\}/.exec(src)[1];
	const uploadDatesFrom = new Function("rows", body);
	const m = uploadDatesFrom([{ hash: "a", at: 5 }, { hash: "b" }, null]);
	assert.deepEqual([...m], [["a", 5]]);
});
