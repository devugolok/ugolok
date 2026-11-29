import assert from "node:assert/strict";
import test from "node:test";
import { downloadMediaRef } from "../src/ui/download-media.js";

test("downloadMediaRef: расшифрованный диапазон уходит в saveAs целиком, с именем и mime", async () => {
	const key = new Uint8Array([1, 2, 3]);
	const bytes = new Uint8Array([9, 8, 7]);
	const manifest = { name: "from-manifest.jpg", mime: "image/jpeg", size: 3, chunks: [{}], chunkSize: 3 };
	const calls = [];
	await downloadMediaRef(
		{ digest: "abc", key, mime: "image/png", name: "photo.png", size: 3 },
		{
			serverUrl: "https://blossom.test",
			getManifest: async (digest, opts) => {
				calls.push(["manifest", digest, opts.serverUrl]);
				return manifest;
			},
			getRange: async (gotManifest, gotKey, start, end, opts) => {
				calls.push(["range", gotManifest, gotKey, start, end, opts.serverUrl]);
				return bytes;
			},
			saveAs: async (file) => {
				calls.push(["save", file]);
			},
		},
	);
	assert.deepEqual(calls, [
		["manifest", "abc", "https://blossom.test"],
		["range", manifest, key, 0, 3, "https://blossom.test"],
		["save", { name: "photo.png", mime: "image/png", data: bytes }],
	]);
});

test("downloadMediaRef: без ключа не ходит в сеть", async () => {
	await assert.rejects(() => downloadMediaRef({ digest: "abc" }, { getManifest: async () => { throw new Error("network"); } }), /file key missing/);
});
