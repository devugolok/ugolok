// NAY-155. Файл залит на другой blossom. Браузер прячет чужой ответ
// (часто 404 без CORS) как NetworkError / Failed to fetch. Активный сервер
// при этом другой — честная фраза, не английский текст браузера.
// NAY-157. Тот же голый отказ, если в дескрипторе поля servers нет.
// NAY-158. Тот же голый текст, даже если подсказка уже называет активный
// blossom (блоба там нет) или у ошибки уже есть .key / .status / AbortError.
// HTTP-ответ и иной сетевой отказ при такой подсказке остаются как были.
import { test } from "node:test";
import assert from "node:assert/strict";
import { foreignBlobError } from "../src/domain/files/foreign-blob.js";
import { clearManifestCache } from "../src/domain/files/content.js";
import { resetRememberedServers } from "../src/domain/files/blob.js";
import { registerUserServers, resetUserServers } from "../src/domain/files/servers.js";
import { resetRuntimeConfig } from "../src/domain/settings/runtime-config.js";
import { acquireMediaUrl, releaseMediaUrlHandle } from "../src/domain/media/adapters/media-url.js";
import { downloadMessageAttachment } from "../src/domain/messaging/attachments.js";
import { errorMessage, setLocale, t } from "../src/ui/signals/i18n.js";

const ISLE = "https://files.isle.example";
const OLD = "https://blossom.test.example";

function networkError(message = "NetworkError when attempting to fetch resource.") {
	const err = new TypeError(message);
	err.code = "network-failed";
	return err;
}

function withoutDelay(run) {
	const orig = globalThis.setTimeout;
	globalThis.setTimeout = (fn, _ms, ...args) => orig(fn, 0, ...args);
	return Promise.resolve()
		.then(run)
		.finally(() => {
			globalThis.setTimeout = orig;
		});
}

test("чужой blossom: голый NetworkError заменяется, в том числе при подсказке на активный сервер; HTTP-ответ — нет", () => {
	const net = networkError();
	const mapped = foreignBlobError(net, [OLD], ISLE);
	assert.equal(mapped.key, "errors.fileOnAnotherServer");
	assert.equal(mapped.cause, net);

	const own = networkError();
	assert.equal(foreignBlobError(own, [ISLE], ISLE).key, "errors.fileOnAnotherServer");
	assert.equal(foreignBlobError(own, [ISLE], ISLE).cause, own);
	assert.equal(foreignBlobError(networkError(), [`${ISLE}/`], `${ISLE}/`).key, "errors.fileOnAnotherServer");
	const tagged = Object.assign(networkError(), { status: 404, key: "errors.blobGone" });
	assert.equal(foreignBlobError(tagged, [ISLE], ISLE).key, "errors.fileOnAnotherServer");
	assert.equal(foreignBlobError(tagged, [ISLE], ISLE).cause, tagged);
	const aborted = new DOMException("NetworkError when attempting to fetch resource.", "AbortError");
	assert.equal(foreignBlobError(aborted, [ISLE], ISLE).key, "errors.fileOnAnotherServer");
	const otherNet = Object.assign(new TypeError("socket hang up"), { code: "network-failed" });
	assert.equal(foreignBlobError(otherNet, [ISLE], ISLE), otherNet);

	const noHint = networkError();
	assert.equal(foreignBlobError(noHint, null, ISLE).key, "errors.fileOnAnotherServer");
	assert.equal(foreignBlobError(noHint, null, ISLE).cause, noHint);
	const emptyHint = networkError();
	assert.equal(foreignBlobError(emptyHint, [], ISLE).key, "errors.fileOnAnotherServer");
	assert.equal(foreignBlobError(new TypeError("Failed to fetch"), undefined, ISLE).key, "errors.fileOnAnotherServer");
	assert.equal(foreignBlobError(new TypeError("Load failed"), undefined, ISLE).key, "errors.fileOnAnotherServer");
	const noActive = networkError();
	assert.equal(foreignBlobError(noActive, null, ""), noActive);
	const alsoHere = networkError();
	assert.equal(foreignBlobError(alsoHere, [OLD, ISLE], ISLE).key, "errors.fileOnAnotherServer");

	assert.equal(foreignBlobError(new TypeError("Failed to fetch"), [OLD], ISLE).key, "errors.fileOnAnotherServer");
	assert.equal(foreignBlobError(new TypeError("Load failed"), [OLD], ISLE).key, "errors.fileOnAnotherServer");

	const http404 = Object.assign(new Error("Blossom download failed: 404"), { status: 404 });
	assert.equal(foreignBlobError(http404, [OLD], ISLE), http404);
	const http502 = Object.assign(new Error("Blossom download failed: 502"), { status: 502, code: "network-failed" });
	assert.equal(foreignBlobError(http502, [OLD], ISLE), http502);
});

test("текст плеера: вместо NetworkError — файл на другом сервере", () => {
	setLocale("ru");
	const mapped = foreignBlobError(networkError(), [OLD], ISLE);
	const bare = foreignBlobError(networkError(), null, ISLE);
	const hintedActive = foreignBlobError(networkError(), [ISLE], ISLE);
	const text = t("attachment.videoLoadError", { error: errorMessage(mapped) });
	const bareText = t("attachment.videoLoadError", { error: errorMessage(bare) });
	const activeText = t("attachment.videoLoadError", { error: errorMessage(hintedActive) });
	const imageText = t("attachment.imageLoadError", { error: errorMessage(hintedActive) });
	assert.equal(text, "Не удалось загрузить видео: Файл лежит на другом сервере и поэтому недоступен.");
	assert.equal(bareText, text);
	assert.equal(activeText, text);
	assert.equal(imageText, "Не удалось загрузить картинку: Файл лежит на другом сервере и поэтому недоступен.");
	assert.equal(text.includes("NetworkError"), false);
});

test("acquireMediaUrl и скачивание вложения: NetworkError с чужого сервера становится этой фразой", async () => {
	resetUserServers();
	resetRuntimeConfig();
	clearManifestCache();
	resetRememberedServers();
	registerUserServers({ activeUrl: ISLE, urls: [ISLE, OLD] });
	const fetchImpl = async () => {
		throw new TypeError("NetworkError when attempting to fetch resource.");
	};
	const videoDigest = "ab".repeat(32);
	const ownDigest = "cd".repeat(32);
	const bareDigest = "12".repeat(32);
	try {
		await withoutDelay(async () => {
			await assert.rejects(
				acquireMediaUrl(
					{ digest: videoDigest, key: new Uint8Array(32), mime: "video/mp4", name: "old.mp4", size: 4, servers: [OLD] },
					{ serverUrl: ISLE, fetchImpl, useFilesContentBridge: true },
				),
				(err) => err.key === "errors.fileOnAnotherServer",
			);
			await assert.rejects(
				acquireMediaUrl(
					{ digest: bareDigest, key: new Uint8Array(32), mime: "video/mp4", name: "bare.mp4", size: 4 },
					{ serverUrl: ISLE, fetchImpl, useFilesContentBridge: true },
				),
				(err) => err.key === "errors.fileOnAnotherServer",
			);
			await assert.rejects(
				acquireMediaUrl(
					{ digest: ownDigest, key: new Uint8Array(32), mime: "video/mp4", name: "own.mp4", size: 4, servers: [ISLE] },
					{ serverUrl: ISLE, fetchImpl, useFilesContentBridge: true },
				),
				(err) => err.key === "errors.fileOnAnotherServer",
			);
			await assert.rejects(
				downloadMessageAttachment(
					{ manifestDigest: "56".repeat(32), fileKey: "AAAA", servers: [ISLE] },
					{ serverUrl: ISLE, fetchImpl },
				),
				(err) => err.key === "errors.fileOnAnotherServer",
			);
			await assert.rejects(
				downloadMessageAttachment(
					{ manifestDigest: "ef".repeat(32), fileKey: "AAAA", servers: [OLD] },
					{ serverUrl: ISLE, fetchImpl },
				),
				(err) => err.key === "errors.fileOnAnotherServer",
			);
			await assert.rejects(
				downloadMessageAttachment(
					{ manifestDigest: "34".repeat(32), fileKey: "AAAA" },
					{ serverUrl: ISLE, fetchImpl },
				),
				(err) => err.key === "errors.fileOnAnotherServer",
			);
		});
	} finally {
		await releaseMediaUrlHandle(videoDigest);
		await releaseMediaUrlHandle(ownDigest);
		await releaseMediaUrlHandle(bareDigest);
		resetUserServers();
		resetRuntimeConfig();
		clearManifestCache();
		resetRememberedServers();
	}
});
