import { test } from "node:test";
import assert from "node:assert/strict";
import {
	isMeteredConnection,
	autoDownloadAllowed,
	setAutoDownloadMode,
	getAutoDownloadMode,
	enqueueBackgroundDownloads,
	cancelBackgroundDownloads,
	backgroundDownloadStats,
	DEFAULT_AUTO_DOWNLOAD_MODE,
	MAX_FILE_BYTES,
} from "../src/domain/files/background-download.js";
import { createRequestQueue, PRIORITY } from "../src/core/transport/request-queue.js";

test("isMeteredConnection: мобильная сеть и экономия трафика — платные, Wi-Fi и неизвестная — нет", () => {
	assert.equal(isMeteredConnection({ type: "cellular" }), true);
	assert.equal(isMeteredConnection({ type: "wifi", saveData: true }), true);
	assert.equal(isMeteredConnection({ type: "wifi" }), false);
	assert.equal(isMeteredConnection({}), false, "компьютер: тип сети неизвестен");
	assert.equal(isMeteredConnection(undefined), false);
});

test("autoDownloadAllowed: режимы always / wifi / never", () => {
	setAutoDownloadMode("wifi");
	assert.equal(autoDownloadAllowed({ type: "cellular" }), false);
	assert.equal(autoDownloadAllowed({ type: "wifi" }), true);
	setAutoDownloadMode("always");
	assert.equal(autoDownloadAllowed({ type: "cellular" }), true);
	setAutoDownloadMode("never");
	assert.equal(autoDownloadAllowed({ type: "wifi" }), false);
	setAutoDownloadMode("что-то странное");
	assert.equal(getAutoDownloadMode(), DEFAULT_AUTO_DOWNLOAD_MODE, "неизвестное значение — режим по умолчанию");
});

test("enqueueBackgroundDownloads: без владельца кэша (заблокировано) очередь не копится", async () => {
	setAutoDownloadMode("always");
	cancelBackgroundDownloads();
	enqueueBackgroundDownloads([
		{ manifestDigest: "a".repeat(64), size: 1000 },
		{ manifestDigest: "b".repeat(64), size: MAX_FILE_BYTES + 1 },
		{ manifestDigest: "c".repeat(64), voice: true },
	]);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(backgroundDownloadStats().queued, 0);
	assert.equal(backgroundDownloadStats().running, false);
	cancelBackgroundDownloads();
});

test("очередь: BACKGROUND занимает не больше backgroundMax слотов и пропускает PREVIEW вперёд", async () => {
	const q = createRequestQueue({ limit: 8, playerMax: 6, otherMax: 6, backgroundMax: 2 });
	const order = [];
	let maxBg = 0;
	const hold = [];
	const job = (tag) => () =>
		new Promise((resolve) => {
			order.push(tag);
			maxBg = Math.max(maxBg, q.stats.runningByPriority.background);
			hold.push(resolve);
		});
	const all = [];
	for (let i = 0; i < 5; i++) all.push(q.schedule(PRIORITY.BACKGROUND, job(`bg${i}`)));
	all.push(q.schedule(PRIORITY.PREVIEW, job("preview")));
	assert.equal(maxBg, 2, "фон не больше двух одновременно");
	assert.ok(order.includes("preview"), "превью стартовало сразу, не дожидаясь фона");
	while (hold.length) hold.shift()();
	await new Promise((r) => setTimeout(r, 0));
	while (hold.length) hold.shift()();
	await new Promise((r) => setTimeout(r, 0));
	while (hold.length) hold.shift()();
	await Promise.all(all);
	assert.equal(maxBg, 2);
});
