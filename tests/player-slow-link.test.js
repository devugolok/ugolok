import { test } from "node:test";
import assert from "node:assert/strict";
import { downloadBlobRange } from "../src/domain/files/blob.js";
import { putStream, prefetchCipherChunks, getChunk, clearManifestCache } from "../src/domain/files/content.js";
import { createChunkCache } from "../src/domain/files/chunk-cache.js";
import { createPlayerSession } from "../src/domain/files/player-session.js";
import { createRequestQueue, PRIORITY } from "../src/core/transport/request-queue.js";
import { createThroughputMeter, coalesceBytesFor, readAheadBytesFor, runConcurrencyFor, COALESCE_MIN_BYTES, COALESCE_MAX_BYTES, READ_AHEAD_MIN_BYTES } from "../src/domain/files/range-throughput.js";
import { locateMoov, isMp4Family } from "../src/domain/media/mp4-layout.js";

const PRIV = new Uint8Array(32).fill(5);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// Ответ 206, тело которого выдаётся по частям вручную (push/close/hang).
function streamingResponse() {
	const queue = [];
	let waiting = null;
	let closed = false;
	const reader = {
		read() {
			if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() });
			if (closed) return Promise.resolve({ done: true, value: undefined });
			return new Promise((resolve) => (waiting = resolve));
		},
		cancel() {},
	};
	const flush = () => {
		if (!waiting) return;
		const w = waiting;
		if (queue.length > 0) {
			waiting = null;
			w({ done: false, value: queue.shift() });
		} else if (closed) {
			waiting = null;
			w({ done: true, value: undefined });
		}
	};
	return {
		response: { ok: true, status: 206, body: { getReader: () => reader } },
		push(bytes) {
			queue.push(bytes);
			flush();
		},
		close() {
			closed = true;
			flush();
		},
	};
}

function bytesOf(n, seed = 1) {
	const a = new Uint8Array(n);
	for (let i = 0; i < n; i++) a[i] = (i * 7 + seed) & 255;
	return a;
}

test("downloadBlobRange: тело читается потоком, onData видит каждую порцию", async () => {
	const data = bytesOf(1000);
	const s = streamingResponse();
	const seen = [];
	const p = downloadBlobRange("https://b.test", "aa", 0, 999, { fetchImpl: async () => s.response, onData: (n) => seen.push(n) });
	await tick();
	s.push(data.subarray(0, 300));
	await tick();
	assert.deepEqual(seen, [300]);
	s.push(data.subarray(300));
	s.close();
	const out = await p;
	assert.deepEqual(out, data);
	assert.deepEqual(seen, [300, 1000]);
});

test("downloadBlobRange: простой тела -> продолжение с полученного места, не заново (дубли 2026-10-21)", async () => {
	const data = bytesOf(1000, 3);
	const ranges = [];
	let call = 0;
	const fetchImpl = async (url, opts) => {
		ranges.push(opts.headers.Range);
		call++;
		const s = streamingResponse();
		const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.Range);
		const from = Number(m[1]);
		if (call === 1) {
			setTimeout(() => s.push(data.subarray(from, from + 400)), 1);
			// дальше тишина — должен сработать простой (idleTimeoutMs)
		} else {
			setTimeout(() => {
				s.push(data.subarray(from));
				s.close();
			}, 1);
		}
		opts.signal?.addEventListener("abort", () => s.close());
		return s.response;
	};
	const out = await downloadBlobRange("https://b.test", "bb", 0, 999, { fetchImpl, idleTimeoutMs: 40, retries: 0, backoffMs: 1 });
	assert.deepEqual(out, data);
	assert.deepEqual(ranges, ["bytes=0-999", "bytes=400-999"]);
});

test("downloadBlobRange: попытки без байтов исчерпывают retries, с байтами — нет", async () => {
	let calls = 0;
	const fetchImpl = async (url, opts) => {
		calls++;
		const s = streamingResponse();
		opts.signal?.addEventListener("abort", () => s.close());
		return s.response; // ни байта
	};
	await assert.rejects(downloadBlobRange("https://b.test", "cc", 0, 99, { fetchImpl, idleTimeoutMs: 15, retries: 1, backoffMs: 1 }), (err) => err.code === "range-stalled");
	assert.equal(calls, 2);
});

test("downloadBlobRange: внешняя отмена не повторяется", async () => {
	const ctl = new AbortController();
	let calls = 0;
	const fetchImpl = async (url, opts) => {
		calls++;
		const s = streamingResponse();
		opts.signal?.addEventListener("abort", () => s.close());
		setTimeout(() => ctl.abort(), 5);
		return s.response;
	};
	await assert.rejects(downloadBlobRange("https://b.test", "dd", 0, 99, { fetchImpl, signal: ctl.signal, retries: 3 }), (err) => err.name === "AbortError");
	assert.equal(calls, 1);
});

// Blossom, отдающий Range ПОТОКОМ и порциями по 4 КБ с паузой — медленный канал.
function slowStreamingBlossom({ pieceBytes = 4096, pauseMs = 2 } = {}) {
	const store = new Map();
	const ranges = [];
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
		const from = Number(m[1]);
		const to = Number(m[2]);
		ranges.push([from, to]);
		const s = streamingResponse();
		(async () => {
			for (let o = from; o <= to; o += pieceBytes) {
				await tick(pauseMs);
				s.push(bytes.slice(o, Math.min(to + 1, o + pieceBytes)));
			}
			s.close();
		})();
		return s.response;
	};
	return { fetchImpl, ranges };
}

async function upload(fetchImpl, original, chunkSize, mime = "video/mp4") {
	return putStream(original, { name: "v.mp4", mime, chunkSize, serverUrl: "https://b.test", privateKey: PRIV, fetchImpl });
}

test("prefetchCipherChunks: первый чанк склейки отдаётся до конца склейки", async () => {
	clearManifestCache();
	const b = slowStreamingBlossom({ pieceBytes: 8192, pauseMs: 3 });
	const chunkSize = 64 * 1024;
	const original = bytesOf(10 * chunkSize, 9);
	const { manifest, fileKey } = await upload(b.fetchImpl, original, chunkSize);
	b.ranges.length = 0;
	const all = prefetchCipherChunks(manifest, [...Array(10).keys()], { serverUrl: "https://b.test", fetchImpl: b.fetchImpl, priority: PRIORITY.PLAYER });
	let allDone = false;
	all.then(() => (allDone = true));
	const first = await getChunk(manifest, fileKey, 0, { serverUrl: "https://b.test", fetchImpl: b.fetchImpl, priority: PRIORITY.PLAYER });
	assert.deepEqual(first, original.subarray(0, chunkSize));
	assert.equal(allDone, false, "чанк 0 должен прийти раньше всей склейки");
	assert.equal(b.ranges.length, 1, "один склеенный Range, без отдельного запроса на чанк 0");
	await all;
	const last = await getChunk(manifest, fileKey, 9, { serverUrl: "https://b.test", fetchImpl: b.fetchImpl });
	assert.deepEqual(last, original.subarray(9 * chunkSize));
});

test("range-throughput: оценка по окну, размеры склейки/упреждения по скорости", () => {
	let t = 0;
	const m = createThroughputMeter({ windowMs: 4000, minSampleMs: 800, now: () => t });
	assert.equal(m.estimate(), null);
	m.note(50_000);
	t = 500;
	m.note(50_000);
	assert.equal(m.estimate(), null, "меньше minSampleMs — ещё не решаем");
	t = 1000;
	m.note(100_000);
	assert.equal(Math.round(m.estimate()), 200_000);
	t = 20_000;
	assert.equal(Math.round(m.estimate()), 200_000, "после простоя — последняя оценка, не ноль");

	assert.equal(coalesceBytesFor(null), COALESCE_MAX_BYTES);
	assert.equal(coalesceBytesFor(60_000), COALESCE_MIN_BYTES);
	assert.equal(coalesceBytesFor(700_000), 700_000);
	assert.equal(coalesceBytesFor(10_000_000), COALESCE_MAX_BYTES);
	const max = 3 * 1024 * 1024;
	assert.equal(readAheadBytesFor(null, max), max);
	assert.equal(readAheadBytesFor(60_000, max), READ_AHEAD_MIN_BYTES);
	assert.equal(readAheadBytesFor(10_000_000, max), max);
	assert.equal(runConcurrencyFor(60_000, 6), 1);
	assert.equal(runConcurrencyFor(5_000_000, 6), 6);
	assert.equal(runConcurrencyFor(null, 6), 6);
});

test("очередь: AHEAD уступает PLAYER, promote() поднимает ещё не начатый запрос", async () => {
	const q = createRequestQueue({ limit: 1, playerMax: 1, otherMax: 1 });
	const order = [];
	let release;
	const blocker = q.schedule(PRIORITY.PLAYER, () => new Promise((r) => (release = r)));
	let handle;
	const preview = q.schedule(PRIORITY.PREVIEW, async () => order.push("preview"));
	const ahead = q.schedule(PRIORITY.AHEAD, async () => order.push("ahead"), { onQueued: (h) => (handle = h) });
	const overlay = q.schedule(PRIORITY.OVERLAY, async () => order.push("overlay"));
	assert.ok(handle);
	release();
	await Promise.all([blocker, preview, ahead, overlay]);
	assert.deepEqual(order, ["ahead", "overlay", "preview"]);

	const order2 = [];
	let release2;
	const b2 = q.schedule(PRIORITY.PLAYER, () => new Promise((r) => (release2 = r)));
	let h2;
	const low = q.schedule(PRIORITY.PREVIEW, async () => order2.push("promoted"), { onQueued: (h) => (h2 = h) });
	const ov = q.schedule(PRIORITY.OVERLAY, async () => order2.push("overlay"));
	h2.promote(PRIORITY.PLAYER);
	release2();
	await Promise.all([b2, low, ov]);
	assert.deepEqual(order2, ["promoted", "overlay"]);
	assert.equal(q.stats.running, 0);
});

function box(type, size, extra = 0) {
	const b = new Uint8Array(8 + extra);
	new DataView(b.buffer).setUint32(0, size);
	for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
	return b;
}
function concat(...parts) {
	const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

test("locateMoov: moov в начале, moov после mdat, largesize, не MP4", () => {
	const ftyp = box("ftyp", 24, 16);
	assert.deepEqual(locateMoov(concat(ftyp, box("moov", 1000)), 100_000), { moov: "start", offset: 24 });
	const head = concat(ftyp, box("free", 8), box("mdat", 90_000));
	assert.deepEqual(locateMoov(head, 100_000), { moov: "tail", tailStart: 24 + 8 + 90_000 });
	const large = new Uint8Array(16);
	new DataView(large.buffer).setUint32(0, 1);
	large.set([109, 100, 97, 116], 4); // "mdat"
	new DataView(large.buffer).setUint32(12, 50_000);
	assert.deepEqual(locateMoov(concat(ftyp, large), 60_000), { moov: "tail", tailStart: 24 + 50_000 });
	assert.equal(locateMoov(concat(ftyp, box("mdat", 0)), 60_000), null, "mdat до конца файла — moov после него нет");
	assert.equal(locateMoov(new TextEncoder().encode("RIFF....WEBPVP8 "), 1000), null);
	assert.equal(isMp4Family("video/mp4"), true);
	assert.equal(isMp4Family("video/webm"), false);
});

test("плеер: moov в конце -> хвост подкачивается сразу после чанка 0 (PLAYER)", async () => {
	clearManifestCache();
	const b = slowStreamingBlossom({ pieceBytes: 65536, pauseMs: 0 });
	const chunkSize = 64 * 1024;
	const size = 30 * chunkSize;
	const original = bytesOf(size, 4);
	const ftyp = box("ftyp", 24, 16);
	const tailStart = size - 100_000; // moov — последние ~100 КБ
	original.set(concat(ftyp, box("mdat", tailStart - 24)), 0);
	const { manifest, fileKey } = await upload(b.fetchImpl, original, chunkSize);
	b.ranges.length = 0;
	const session = createPlayerSession({ manifest, fileKey, serverUrl: "https://b.test", cache: createChunkCache(), fetchImpl: b.fetchImpl, readAheadBytes: 0 });
	const first = await session.readRange(0, 1000);
	assert.deepEqual(first, original.subarray(0, 1000));
	await tick(50);
	const cipherChunk = chunkSize + 16;
	const tailChunk = Math.floor(tailStart / chunkSize);
	assert.ok(
		b.ranges.some(([from, to]) => from <= tailChunk * cipherChunk && to >= tailChunk * cipherChunk),
		`хвост с moov не заказан: ${JSON.stringify(b.ranges)}`,
	);
	assert.ok(b.ranges.some(([, to]) => to === manifest.size + manifest.chunks.length * 16 - 1), "последний чанк файла заказан");
});

test("плеер: moov в начале -> хвост не трогается", async () => {
	clearManifestCache();
	const b = slowStreamingBlossom({ pieceBytes: 65536, pauseMs: 0 });
	const chunkSize = 64 * 1024;
	const size = 30 * chunkSize;
	const original = bytesOf(size, 6);
	original.set(concat(box("ftyp", 24, 16), box("moov", 2000)), 0);
	const { manifest, fileKey } = await upload(b.fetchImpl, original, chunkSize);
	b.ranges.length = 0;
	const session = createPlayerSession({ manifest, fileKey, serverUrl: "https://b.test", cache: createChunkCache(), fetchImpl: b.fetchImpl, readAheadBytes: 0 });
	await session.readRange(0, 1000);
	await tick(50);
	const maxEnd = Math.max(...b.ranges.map((r) => r[1]));
	assert.ok(maxEnd < 3 * (chunkSize + 16), `лишний хвост: ${maxEnd}`);
});
