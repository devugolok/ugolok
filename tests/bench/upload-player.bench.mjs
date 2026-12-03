// Ручной замер (не входит в npm test): node tests/bench/upload-player.bench.mjs
// 1) подготовка заливки 12 МБ: сколько SHA-256 оставалось в ГЛАВНОМ потоке
//    (было: digest каждого чанка + хеш всего блоба; стало: 0 — chunk-sealer в воркере);
// 2) плеер на медленном канале: время до первого чанка склейки 1 МБ
//    (было: чанк отдаётся после всего Range; стало: по мере прихода тела).
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { encryptChunk } from "../../src/domain/files/crypto.js";
import { createChunkSealer } from "../../src/domain/files/chunk-sealer.js";
import { chunkSizeFor } from "../../src/domain/media/upload-plan.js";
import { putStream, prefetchCipherChunks, getChunk, clearManifestCache } from "../../src/domain/files/content.js";
import { PRIORITY } from "../../src/core/transport/request-queue.js";

const MB = 1024 * 1024;
const size = 12 * MB;
const fileKey = crypto.getRandomValues(new Uint8Array(32));
const data = new Uint8Array(size);
for (let o = 0; o < size; o += 65536) crypto.getRandomValues(data.subarray(o, Math.min(size, o + 65536)));
const chunk = chunkSizeFor(size);

// --- 1. подготовка ---
const ciphers = [];
for (let i = 0, s = 0; s < size; i++, s += chunk) ciphers.push(await encryptChunk(data.subarray(s, Math.min(size, s + chunk)), fileKey, i));
let t0 = performance.now();
for (const c of ciphers) bytesToHex(sha256(c));
const whole = new Uint8Array(ciphers.reduce((n, c) => n + c.length, 0));
let off = 0;
for (const c of ciphers) (whole.set(c, off), (off += c.length));
bytesToHex(sha256(whole));
const oldMainMs = performance.now() - t0;
t0 = performance.now();
const sealer = createChunkSealer();
for (let i = 0, s = 0; s < size; i++, s += chunk) await sealer.seal(data.subarray(s, Math.min(size, s + chunk)), fileKey, i);
sealer.finish();
const sealerMs = performance.now() - t0;
console.log(`prep 12 MB (chunk ${chunk / 1024} KB): main-thread SHA-256 before ${oldMainMs.toFixed(0)} ms (Mac/node; phone ~5-10x) -> after 0 ms; worker sealer total (encrypt+hash) ${sealerMs.toFixed(0)} ms`);

// --- 2. плеер, медленный канал ---
const LINK_BPS = Number(process.env.LINK_KBPS || 256) * 1024;
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
function blossom(streaming) {
	const store = new Map();
	return async (url, opts = {}) => {
		if (opts.method === "PUT") {
			const body = new Uint8Array(opts.body);
			const d = bytesToHex(sha256(body));
			store.set(d, body);
			return { ok: true, status: 200, json: async () => ({ sha256: d, size: body.length }), text: async () => "" };
		}
		if (opts.method === "HEAD") return { ok: true, status: 200, headers: { get: () => null }, text: async () => "" };
		const bytes = store.get(url.split("/").at(-1));
		const m = /bytes=(\d+)-(\d+)/.exec(opts.headers?.Range ?? "");
		const slice = m ? bytes.slice(Number(m[1]), Number(m[2]) + 1) : bytes;
		const piece = 16 * 1024;
		const pauseMs = (piece / LINK_BPS) * 1000;
		if (!streaming) {
			// старое поведение: тело целиком (arrayBuffer) после передачи всего Range
			return { ok: true, status: 206, arrayBuffer: async () => (await tick((slice.length / LINK_BPS) * 1000), slice.buffer) };
		}
		let o = 0;
		const reader = {
			async read() {
				if (o >= slice.length) return { done: true, value: undefined };
				await tick(pauseMs);
				const v = slice.slice(o, o + piece);
				o += piece;
				return { done: false, value: v };
			},
			cancel() {},
		};
		return { ok: true, status: 206, body: { getReader: () => reader } };
	};
}
const video = data.subarray(0, 2 * MB);
for (const streaming of [false, true]) {
	clearManifestCache();
	const fetchImpl = blossom(streaming);
	const { manifest, fileKey: fk } = await putStream(video, { name: "v.mp4", mime: "video/mp4", chunkSize: 64 * 1024, serverUrl: "https://b.test", privateKey: new Uint8Array(32).fill(1), fetchImpl });
	const start = performance.now();
	prefetchCipherChunks(manifest, [...Array(16).keys()], { serverUrl: "https://b.test", fetchImpl, priority: PRIORITY.PLAYER });
	await getChunk(manifest, fk, 0, { serverUrl: "https://b.test", fetchImpl, priority: PRIORITY.PLAYER });
	console.log(`player first 64 KB chunk @ ${LINK_BPS / 1024} KB/s, 1 MB run: ${streaming ? "after (streaming)" : "before (whole Range)"} ${(performance.now() - start).toFixed(0)} ms`);
	await tick(((16 * 65552) / LINK_BPS) * 1000 + 200); // дать склейке закончиться
}
