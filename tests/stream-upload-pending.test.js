import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sealFileForUpload, uploadSealedFile, sweepStaleChunks, _setPendingStorageForTests, _clearActivePendingForTests } from "../src/domain/files/stream-upload.js";

const PRIV = new Uint8Array(32).fill(4);
const encryptChunk = (chunk) => new Uint8Array([...chunk, ...new Uint8Array(16)]);

function memoryStorage() {
	const map = new Map();
	return {
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => map.set(key, String(value)),
	};
}

// Обрыв дольше окна уборки (20 минут) не должен стирать куски, которые эта
// вкладка ещё докачивает. После «закрытия вкладки» (живого списка нет) — сироты.
test("живая заливка не стирается по сроку; брошенная — стирается", async () => {
	const storage = memoryStorage();
	_clearActivePendingForTests();
	_setPendingStorageForTests(storage);
	try {
		const store = new Map();
		let contentPuts = 0;
		const fetchImpl = async (url, opts = {}) => {
			if (opts.method === "HEAD") return { ok: true, status: 200, headers: { get: () => null } };
			if (opts.method === "DELETE") {
				store.delete(url.split("/").at(-1));
				return { ok: true, status: 200, text: async () => "" };
			}
			if (opts.method === "PUT") {
				const body = new Uint8Array(await new Response(opts.body).arrayBuffer());
				const digest = bytesToHex(sha256(body));
				const isManifest = body[0] === 0x7b;
				if (!isManifest) {
					contentPuts += 1;
					if (contentPuts === 2) throw new TypeError("Failed to fetch");
				}
				store.set(digest, body);
				return { ok: true, status: 200, json: async () => ({ sha256: digest, size: body.length }), text: async () => "" };
			}
			return { ok: false, status: 404, text: async () => "" };
		};
		const file = new Blob([new Uint8Array(250).fill(3)]);
		const sealed = await sealFileForUpload(file, { chunkSize: 100, fileKey: new Uint8Array(32).fill(9) });
		await assert.rejects(
			() =>
				uploadSealedFile(sealed, {
					name: "a.bin",
					mime: "application/octet-stream",
					serverUrl: "https://b.test",
					privateKey: PRIV,
					fetchImpl,
					encryptChunk,
					retries: 0,
					backoffMs: 1,
				}),
			(err) => err instanceof TypeError,
		);
		assert.equal(store.size, 1);
		const kept = [...store.keys()][0];
		await sweepStaleChunks({ privateKey: PRIV, fetchImpl, now: Date.now() + 21 * 60 * 1000 });
		assert.equal(store.has(kept), true);
		_clearActivePendingForTests();
		await sweepStaleChunks({ privateKey: PRIV, fetchImpl, now: Date.now() + 21 * 60 * 1000 });
		assert.equal(store.has(kept), false);
	} finally {
		_setPendingStorageForTests(null);
		_clearActivePendingForTests();
	}
});
