// NAY-161. Вкладка «Видео» играла ролик, который лента называла чужим:
// плеер читает серверы из дескриптора, лента после NAY-159 в сеть не ходила.
// Если манифест открывается с этого сервера или файл уже есть локально,
// лента тоже должна его открывать. Если нет — это чужой файл. На свой
// blossom ничего не переносим.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resetRememberedServers } from "../src/domain/files/blob.js";
import { activeManifestIsForeign } from "../src/domain/files/active-manifest-probe.js";
import { resetForeignDigestMemory } from "../src/domain/files/foreign-blob.js";
import { clearPlaintextCache, putPlaintextBytes } from "../src/domain/media/plaintext-cache.js";
import { resetUserServers } from "../src/domain/files/servers.js";

const ISLE = "https://files.isle.example";
const OLD = "https://blossom.test.example";

function networkError() {
	return new TypeError("NetworkError when attempting to fetch resource.");
}

function okResponse() {
	return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) };
}

test("манифест с сервера из дескриптора — файл можно открыть, активный не нужен", async () => {
	resetForeignDigestMemory();
	resetRememberedServers();
	resetUserServers();
	clearPlaintextCache();
	const digest = "a1".repeat(32);
	const calls = [];
	try {
		const foreign = await activeManifestIsForeign(digest, [OLD], {
			activeUrl: ISLE,
			fetchImpl: async (url) => {
				calls.push(String(url));
				if (String(url).startsWith(`${OLD}/`)) return okResponse();
				throw new Error("активный сервер трогать не нужно");
			},
		});
		assert.equal(foreign, false);
		assert.deepEqual(calls, [`${OLD}/${digest}`]);
		calls.length = 0;
		assert.equal(
			await activeManifestIsForeign(digest, [OLD], {
				activeUrl: ISLE,
				fetchImpl: async () => {
					calls.push("повтор");
					throw networkError();
				},
			}),
			false,
		);
		assert.deepEqual(calls, []);
	} finally {
		resetForeignDigestMemory();
		resetRememberedServers();
		clearPlaintextCache();
	}
});

test("локальная копия открывается без сети", async () => {
	resetForeignDigestMemory();
	resetRememberedServers();
	clearPlaintextCache();
	const digest = "b2".repeat(32);
	putPlaintextBytes(digest, new Uint8Array([1, 2, 3]), "video/mp4");
	try {
		let fetches = 0;
		assert.equal(
			await activeManifestIsForeign(digest, [OLD], {
				activeUrl: ISLE,
				fetchImpl: async () => {
					fetches += 1;
					throw networkError();
				},
			}),
			false,
		);
		assert.equal(fetches, 0);
	} finally {
		resetForeignDigestMemory();
		clearPlaintextCache();
	}
});

test("зонд только читает манифест и не заливает файл на свой сервер", () => {
	const src = readFileSync(new URL("../src/domain/files/active-manifest-probe.js", import.meta.url), "utf8");
	assert.match(src, /resolveReadServers/);
	assert.equal(src.includes("uploadBlob"), false);
	assert.equal(src.includes("seedUploadedFile"), false);
});
