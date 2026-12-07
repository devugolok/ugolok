// NAY-165. Картинка из той же пачки, что играющий ролик, не чужая только
// потому, что активного blossom нет в дескрипторе. Решает зонд: сервер из
// дескриптора или локальная копия. На свой blossom файл не переносим.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { knownForeignAttachment, resetForeignDigestMemory } from "../src/domain/files/foreign-blob.js";
import { registerUserServers, resetUserServers } from "../src/domain/files/servers.js";

const ISLE = "https://files.isle.example";
const OLD = "https://blossom.test.example";

test("картинка и ролик не считаются чужими только по списку servers", () => {
	resetForeignDigestMemory();
	resetUserServers();
	registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
	try {
		const image = { type: "image", manifestDigest: "ab".repeat(32), servers: [OLD] };
		const video = { type: "video", manifestDigest: "cd".repeat(32), servers: [OLD] };
		assert.equal(knownForeignAttachment(image), false);
		assert.equal(knownForeignAttachment(video), false);
	} finally {
		resetForeignDigestMemory();
		resetUserServers();
	}
});

test("картинка в ленте идёт через тот же зонд и не заливается на свой сервер", () => {
	const view = readFileSync(new URL("../src/ui/components/attachment-view.jsx", import.meta.url), "utf8");
	assert.equal(view.includes("listedOnlyElsewhere"), false);
	assert.match(view, /activeManifestIsForeign/);
	assert.equal(view.includes("uploadBlob"), false);
	assert.equal(view.includes("seedUploadedFile"), false);
	const slices = readFileSync(new URL("../src/ui/components/media/attachment-slices.jsx", import.meta.url), "utf8");
	assert.match(slices, /attachment\.type === "video" \|\| attachment\.type === "image"/);
});
