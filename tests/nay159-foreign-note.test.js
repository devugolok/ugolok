// NAY-159. Файл с другого сервера в ленте — строка с иконкой и честной фразой,
// не плеер и не «Повторить». Ответ HTTP своего сервера плеер не отменяет.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	foreignBlobError,
	isFileOnAnotherServer,
	listedOnlyElsewhere,
	resetForeignDigestMemory,
} from "../src/domain/files/foreign-blob.js";
import { activeManifestIsForeign } from "../src/domain/files/active-manifest-probe.js";
import { errorMessage, setLocale, t } from "../src/ui/signals/i18n.js";

const ISLE = "https://files.isle.example";
const OLD = "https://blossom.test.example";

function networkError() {
	const err = new TypeError("NetworkError when attempting to fetch resource.");
	err.code = "network-failed";
	return err;
}

test("подсказка на чужой сервер известна без сети; пустая и свой сервер — нет", () => {
	assert.equal(listedOnlyElsewhere([OLD], ISLE), true);
	assert.equal(listedOnlyElsewhere([`${OLD}/`], ISLE), true);
	assert.equal(listedOnlyElsewhere([ISLE], ISLE), false);
	assert.equal(listedOnlyElsewhere([OLD, ISLE], ISLE), false);
	assert.equal(listedOnlyElsewhere(null, ISLE), false);
	assert.equal(listedOnlyElsewhere([], ISLE), false);
	assert.equal(listedOnlyElsewhere([OLD], ""), false);
	assert.equal(isFileOnAnotherServer(foreignBlobError(networkError(), null, ISLE)), true);
	assert.equal(isFileOnAnotherServer(Object.assign(new Error("Blossom download failed: 404"), { status: 404 })), false);
});

test("текст строки: иконка типа отдельно, фраза та же, без NetworkError", () => {
	setLocale("ru");
	const phrase = t("errors.fileOnAnotherServer");
	assert.equal(
		t("attachment.imageLoadError", { error: phrase }),
		"Не удалось загрузить картинку: Файл лежит на другом сервере и поэтому недоступен.",
	);
	assert.equal(
		t("attachment.videoLoadError", { error: phrase }),
		"Не удалось загрузить видео: Файл лежит на другом сервере и поэтому недоступен.",
	);
	assert.equal(phrase.includes("NetworkError"), false);
	assert.equal(errorMessage(foreignBlobError(networkError(), [OLD], ISLE)), phrase);
});

test("манифест с активного сервера: голый NetworkError — чужой файл; HTTP 404 и успех — нет", async () => {
	resetForeignDigestMemory();
	const digest = "ab".repeat(32);
	const httpDigest = "cd".repeat(32);
	const okDigest = "ef".repeat(32);
	const hinted = "12".repeat(32);
	try {
		// NAY-161: подсказка на чужой сервер больше не решает без сети. Голый
		// NetworkError и с этого сервера, и с активного — файл не открыть.
		assert.equal(
			await activeManifestIsForeign(hinted, [OLD], {
				activeUrl: ISLE,
				fetchImpl: async () => {
					throw new TypeError("NetworkError when attempting to fetch resource.");
				},
			}),
			true,
		);

		const foreign = await activeManifestIsForeign(digest, null, {
			activeUrl: ISLE,
			fetchImpl: async () => {
				throw new TypeError("NetworkError when attempting to fetch resource.");
			},
		});
		assert.equal(foreign, true);
		let secondFetch = 0;
		assert.equal(
			await activeManifestIsForeign(digest, null, {
				activeUrl: ISLE,
				fetchImpl: async () => {
					secondFetch += 1;
					throw new Error("повтор");
				},
			}),
			true,
		);
		assert.equal(secondFetch, 0, "повторно манифест не качаем");

		const http = await activeManifestIsForeign(httpDigest, [ISLE], {
			activeUrl: ISLE,
			fetchImpl: async () => ({ ok: false, status: 404 }),
		});
		assert.equal(http, false);

		const present = await activeManifestIsForeign(okDigest, [ISLE], {
			activeUrl: ISLE,
			fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) }),
		});
		assert.equal(present, false);
	} finally {
		resetForeignDigestMemory();
	}
});

test("лента: чужой файл — строка, не плитка; у своего отказа «Повторить» остаётся", () => {
	const cluster = readFileSync(new URL("../src/ui/components/bubble-attachment-cluster.jsx", import.meta.url), "utf8");
	const image = readFileSync(new URL("../src/ui/components/attachment-view.jsx", import.meta.url), "utf8");
	assert.match(cluster, /class="message-bubble-note"/);
	assert.match(cluster, /<ForeignFileNote /);
	assert.match(cluster, /if \(foreign\) return null/);
	assert.equal(/<div class="bubble-tile[^"]*">\s*<ForeignFileNote/.test(cluster), false);
	assert.match(image, /if \(foreign\) return onForeign \? null : <ForeignFileNote kind="image" \/>/);
	assert.match(image, /t\("attachment\.retry"\)/);
	assert.match(cluster, /class=\{`bubble-tile bubble-tile--video/);
});
