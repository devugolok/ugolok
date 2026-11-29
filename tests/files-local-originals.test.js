import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rememberLocalOriginal, readLocalOriginal, forgetLocalOriginal, clearLocalOriginals, verifyPlaintextAgainstManifest, LOCAL_ORIGINALS_MAX, LOCAL_ORIGINAL_TTL_MS } from "../src/domain/files/local-originals.js";
import { putStream } from "../src/domain/files/content.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Реестр исходных файлов, только что загруженных с устройства: копия для читателей общей папки
// заливается прямо из них, без скачивания обратно с сервера (выбор пользователя, прогон 0.0.27).

const fileOf = (bytes) => new Blob([bytes]);

beforeEach(() => clearLocalOriginals());

test("запомненный оригинал читается целиком; чужой блоб — null", async () => {
	const bytes = new Uint8Array([1, 2, 3, 4]);
	rememberLocalOriginal("blob-a", fileOf(bytes), 1000);
	assert.deepEqual(await readLocalOriginal("blob-a", 4, 1001), bytes);
	assert.equal(await readLocalOriginal("blob-b", 4, 1001), null);
});

test("размер не совпал с манифестом — оригинал не используется", async () => {
	rememberLocalOriginal("blob-a", fileOf(new Uint8Array(4)), 1000);
	assert.equal(await readLocalOriginal("blob-a", 5, 1001), null);
});

test("просроченный оригинал (дольше TTL) забывается", async () => {
	rememberLocalOriginal("blob-a", fileOf(new Uint8Array(4)), 1000);
	assert.equal(await readLocalOriginal("blob-a", 4, 1000 + LOCAL_ORIGINAL_TTL_MS + 1), null);
	assert.equal(await readLocalOriginal("blob-a", 4, 1001), null, "запись удалена, а не просто пропущена");
});

test("ошибка чтения файла (файл исчез с устройства) — null, без исключения", async () => {
	rememberLocalOriginal("blob-a", { size: 4, arrayBuffer: async () => { throw new Error("NotReadableError"); } }, 1000);
	assert.equal(await readLocalOriginal("blob-a", 4, 1001), null);
});

test("реестр ограничен: самые старые вытесняются; forget/clear", async () => {
	for (let i = 0; i <= LOCAL_ORIGINALS_MAX; i++) rememberLocalOriginal(`b${i}`, fileOf(new Uint8Array(1)), 1000);
	assert.equal(await readLocalOriginal("b0", 1, 1001), null, "первый вытеснен");
	assert.ok(await readLocalOriginal(`b${LOCAL_ORIGINALS_MAX}`, 1, 1001));
	forgetLocalOriginal(`b${LOCAL_ORIGINALS_MAX}`);
	assert.equal(await readLocalOriginal(`b${LOCAL_ORIGINALS_MAX}`, 1, 1001), null);
	clearLocalOriginals();
	assert.equal(await readLocalOriginal("b1", 1, 1001), null);
});

test("сверка с манифестом: те же байты — да; изменённый байт — нет (многочанковый файл)", async () => {
	const store = new Map();
	const fetchImpl = async (url, opts = {}) => {
		const body = new Uint8Array(opts.body);
		const digest = bytesToHex(sha256(body));
		store.set(digest, body);
		return { ok: true, status: 200, json: async () => ({ sha256: digest, size: body.length }), text: async () => "" };
	};
	const bytes = crypto.getRandomValues(new Uint8Array(2500));
	const { manifestDigest, fileKey } = await putStream(bytes, { serverUrl: "https://b.test", privateKey: new Uint8Array(32).fill(1), fetchImpl, chunkSize: 1000, name: "x" });
	const manifest = JSON.parse(new TextDecoder().decode(store.get(manifestDigest)));
	assert.equal(manifest.chunks.length, 3);
	assert.equal(verifyPlaintextAgainstManifest(bytes, manifest, fileKey), true);
	const tampered = bytes.slice();
	tampered[2499] ^= 1;
	assert.equal(verifyPlaintextAgainstManifest(tampered, manifest, fileKey), false);
	assert.equal(verifyPlaintextAgainstManifest(bytes.subarray(0, 2499), manifest, fileKey), false);
	assert.equal(verifyPlaintextAgainstManifest(bytes, manifest, crypto.getRandomValues(new Uint8Array(32))), false, "чужой ключ");
});
