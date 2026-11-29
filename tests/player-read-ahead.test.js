import { test } from "node:test";
import assert from "node:assert/strict";
import { putStream } from "../src/domain/files/content.js";
import { createChunkCache } from "../src/domain/files/chunk-cache.js";
import { createPlayerSession } from "../src/domain/files/player-session.js";

const PRIV = new Uint8Array(32).fill(2);

// Фейковый Blossom с искусственной задержкой ответа — чтобы видеть, сколько Range
// одновременно в полёте (суть упреждающей подкачки: задержки VPN перекрываются).
function slowBlossom(delayMs = 15) {
	const store = new Map();
	const ranges = [];
	let inFlight = 0;
	let maxInFlight = 0;
	const fetchImpl = async (url, opts = {}) => {
		if (opts.method === "PUT") {
			const { sha256 } = await import("@noble/hashes/sha2.js");
			const { bytesToHex } = await import("@noble/hashes/utils.js");
			const body = new Uint8Array(opts.body);
			const d = bytesToHex(sha256(body));
			store.set(d, body);
			return { ok: true, status: 200, json: async () => ({ sha256: d, size: body.length }), text: async () => "" };
		}
		const bytes = store.get(url.split("/").pop());
		const m = /bytes=(\d+)-(\d+)/.exec(opts.headers?.Range ?? "");
		if (!bytes || !m) return { ok: false, status: 404, text: async () => "" };
		ranges.push([Number(m[1]), Number(m[2])]);
		inFlight++;
		maxInFlight = Math.max(maxInFlight, inFlight);
		await new Promise((r) => setTimeout(r, delayMs));
		inFlight--;
		const slice = bytes.subarray(Number(m[1]), Number(m[2]) + 1);
		return { ok: true, status: 206, arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) };
	};
	return { fetchImpl, ranges, maxInFlight: () => maxInFlight };
}

async function setup(fetchImpl, size, chunkSize) {
	const original = new Uint8Array(size);
	for (let i = 0; i < size; i++) original[i] = (i * 31 + (i >> 9)) & 255;
	const { manifest, fileKey } = await putStream(original, { name: "v.mp4", mime: "video/mp4", chunkSize, serverUrl: "https://b.test", privateKey: PRIV, fetchImpl });
	return { original, manifest, fileKey };
}

const settle = () => new Promise((r) => setTimeout(r, 200));

test("плеер: после первого окна шифротекст ~readAheadBytes вперёд качается несколькими Range параллельно", async () => {
	const b = slowBlossom();
	const chunkSize = 64 * 1024;
	const { manifest, fileKey, original } = await setup(b.fetchImpl, 40 * chunkSize, chunkSize);
	b.ranges.length = 0;
	const session = createPlayerSession({ manifest, fileKey, serverUrl: "https://b.test", cache: createChunkCache(), fetchImpl: b.fetchImpl, readAheadBytes: 2 * 1024 * 1024 });
	const first = await session.readRange(0, chunkSize);
	assert.deepEqual(first, original.subarray(0, chunkSize));
	await settle();
	const maxEnd = Math.max(...b.ranges.map((r) => r[1]));
	assert.ok(b.maxInFlight() >= 2, `ожидали ≥2 Range одновременно, было ${b.maxInFlight()}`);
	// Окно упреждения ограничено: ~2 МБ шифротекста после первого чанка, не весь файл.
	assert.ok(maxEnd < 34 * (chunkSize + 16), `упреждение ушло слишком далеко: ${maxEnd}`);
	assert.ok(maxEnd > 20 * chunkSize, `упреждение слишком короткое: ${maxEnd}`);

	// Следующие окна берутся из уже скачанного шифротекста — без новой сети.
	const before = b.ranges.length;
	const next = await session.readRange(chunkSize, 8 * chunkSize);
	assert.deepEqual(next, original.subarray(chunkSize, 8 * chunkSize));
	assert.equal(b.ranges.length, before);
});

test("плеер: close() — новых упреждающих заказов нет", async () => {
	const b = slowBlossom(1);
	const chunkSize = 64 * 1024;
	const { manifest, fileKey } = await setup(b.fetchImpl, 40 * chunkSize, chunkSize);
	b.ranges.length = 0;
	const session = createPlayerSession({ manifest, fileKey, serverUrl: "https://b.test", cache: createChunkCache(), fetchImpl: b.fetchImpl });
	session.close();
	await session.readRange(0, chunkSize);
	await settle();
	const maxEnd = Math.max(...b.ranges.map((r) => r[1]));
	assert.ok(maxEnd < 3 * (chunkSize + 16), `после close упреждения быть не должно: ${maxEnd}`);
});

test("плеер: readAheadBytes 0 — прежнее поведение (один чанк вперёд)", async () => {
	const b = slowBlossom(1);
	const chunkSize = 64 * 1024;
	const { manifest, fileKey } = await setup(b.fetchImpl, 20 * chunkSize, chunkSize);
	b.ranges.length = 0;
	const session = createPlayerSession({ manifest, fileKey, serverUrl: "https://b.test", cache: createChunkCache(), fetchImpl: b.fetchImpl, readAheadBytes: 0 });
	await session.readRange(0, chunkSize);
	await settle();
	assert.ok(Math.max(...b.ranges.map((r) => r[1])) < 3 * (chunkSize + 16));
});
