// Отправка вложений, 2026-10-21: честная полоса (фазы + вес по скорости),
// подготовка в воркере (chunk-sealer), превью картинки без второго чтения
// файла, собственный кэш отправителя (seedUploadedFile).
import "fake-indexeddb/auto";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createUploadProgressModel, DEFAULT_PREP_BYTES_PER_SEC, PREP_SPEED_KEY, SEND_SPEED_KEY } from "../src/domain/uploads/upload-progress-model.js";
import { uploadStageLabel } from "../src/ui/upload-stage-label.js";
import { createChunkSealer } from "../src/domain/files/chunk-sealer.js";
import { encryptChunk, decryptChunk } from "../src/domain/files/crypto.js";
import { putFileStreaming } from "../src/domain/files/stream-upload.js";
import { putStream, getRange, getManifest, clearManifestCache } from "../src/domain/files/content.js";
import { setFilesBlobsOwner, seedCipherChunks, getCachedCipherChunk, SEED_MAX_BYTES } from "../src/domain/files/blob-cache.js";
import { db } from "../src/core/store/database.js";
import { createImagePreviewBytes } from "../src/domain/media/attachment-preview.js";

const PRIV = new Uint8Array(32).fill(3);
const MB = 1024 * 1024;

function memoryStorage(initial = {}) {
	const map = new Map(Object.entries(initial));
	return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), map };
}

function clock(start = 0) {
	let t = start;
	return { now: () => t, advance: (ms) => (t += ms) };
}

// ---------- 1. Честная полоса ----------

test("progress: phases are labelled and the bar never goes backwards", () => {
	const c = clock();
	// Сеть с прошлой отправки запомнена: ~3,5 МБ/с (как в замере Android 2026-10-21).
	const m = createUploadProgressModel([11 * MB], { now: c.now, storage: memoryStorage({ [SEND_SPEED_KEY]: String(3.5 * MB) }) });
	assert.equal(m.snapshot().phase, "preparing");
	const seen = [];
	for (let i = 1; i <= 10; i++) {
		c.advance(1500); // подготовка медленная: ~0,73 МБ/с
		seen.push(m.update(0, { phase: "encrypt", chunksDone: i, chunksTotal: 10, bytesDone: (i * 11 * MB) / 10 }));
	}
	assert.ok(seen.every((s) => s.phase === "preparing"));
	for (let i = 1; i <= 10; i++) {
		c.advance(300); // сеть быстрая: ~3,7 МБ/с — веса пересчитываются, полоса не должна откатиться
		seen.push(m.update(0, { phase: "upload", bytesSent: (i * 11.2 * MB) / 10, bytesTotal: 11.2 * MB }));
	}
	assert.equal(seen.at(-1).phase, "sending");
	seen.push(m.update(0, { phase: "manifest" }));
	assert.equal(seen.at(-1).phase, "finishing");
	seen.push(m.done(0));
	for (let i = 1; i < seen.length; i++) assert.ok(seen[i].fraction >= seen[i - 1].fraction, `step ${i}: ${seen[i - 1].fraction} -> ${seen[i].fraction}`);
	assert.ok(seen.slice(0, -1).every((s) => s.fraction <= 0.99), "until done it never reaches 100%");
	assert.equal(seen.at(-1).fraction, 1);
	assert.equal(seen.at(-1).phase, "done");
	// Подготовка заняла ~83% времени — полоса к её концу это и показывает (было фиксированные 40%).
	assert.ok(seen[9].fraction > 0.7, `prep end at ${seen[9].fraction}`);
});

test("progress: куски по очереди не помечают весь файл подготовленным после первого PUT", () => {
	const size = 4 * MB;
	const m = createUploadProgressModel([size], { now: () => 0, storage: memoryStorage() });
	m.update(0, { phase: "encrypt", chunksDone: 1, chunksTotal: 4, bytesDone: MB });
	const first = m.update(0, { phase: "upload", bytesSent: MB, bytesTotal: size });
	assert.ok(first.prepFraction < 0.5, `prep ${first.prepFraction}`);
	assert.equal(first.phase, "sending");
	const mid = m.update(0, { phase: "encrypt", chunksDone: 2, chunksTotal: 4, bytesDone: 2 * MB });
	assert.equal(mid.phase, "sending", "подпись не возвращается к подготовке на каждом куске");
	assert.ok(mid.fraction >= first.fraction);
	assert.ok(mid.prepFraction < 1);
});

test("progress: sentBytes counts real network bytes (in file bytes), not preparation", () => {
	const c = clock();
	const m = createUploadProgressModel([10 * MB], { now: c.now, storage: memoryStorage() });
	c.advance(1000);
	let s = m.update(0, { phase: "encrypt", chunksDone: 5, chunksTotal: 5, bytesDone: 10 * MB });
	assert.equal(s.sentBytes, 0);
	assert.equal(s.prepFraction, 1);
	s = m.update(0, { phase: "upload", bytesSent: 5.1 * MB, bytesTotal: 10.2 * MB });
	assert.equal(s.sentBytes, 5 * MB);
	assert.equal(s.totalBytes, 10 * MB);
});

test("progress: measured speeds are remembered and used as the next prior", () => {
	const storage = memoryStorage();
	const c = clock();
	const m = createUploadProgressModel([8 * MB], { now: c.now, storage });
	m.update(0, { phase: "encrypt", chunksDone: 0, chunksTotal: 4, bytesDone: 0 });
	c.advance(4000);
	m.update(0, { phase: "encrypt", chunksDone: 4, chunksTotal: 4, bytesDone: 8 * MB });
	m.update(0, { phase: "upload", bytesSent: 0, bytesTotal: 8 * MB });
	c.advance(1000);
	m.update(0, { phase: "upload", bytesSent: 8 * MB, bytesTotal: 8 * MB });
	m.update(0, { phase: "manifest" });
	assert.equal(Number(storage.map.get(PREP_SPEED_KEY)), 2 * MB);
	assert.equal(Number(storage.map.get(SEND_SPEED_KEY)), 8 * MB);

	// Следующая отправка: подготовка — 4/5 ожидаемого времени, поэтому её конец ≈ 80%.
	const next = createUploadProgressModel([8 * MB], { now: c.now, storage });
	const s = next.update(0, { phase: "encrypt", chunksDone: 4, chunksTotal: 4, bytesDone: 8 * MB });
	assert.ok(Math.abs(s.fraction - 0.8) < 0.01, `fraction ${s.fraction}`);
});

test("progress: broken storage falls back to defaults; failed file is closed by done()", () => {
	const storage = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
	const m = createUploadProgressModel([1 * MB, 1 * MB], { storage });
	const a = m.update(0, { phase: "encrypt", chunksDone: 1, chunksTotal: 1 });
	assert.ok(a.fraction > 0 && a.fraction < 0.5);
	const b = m.done(0); // первый упал — дальше второй
	assert.ok(b.fraction >= a.fraction);
	assert.equal(m.done(1).fraction, 1);
	assert.ok(DEFAULT_PREP_BYTES_PER_SEC > 0);
});

test("progress label: Подготовка / Отправка X / Y / Завершаю, legacy without phase", () => {
	const t = (key, params) => `${key}${params ? JSON.stringify(params) : ""}`;
	assert.equal(uploadStageLabel(t, { phase: "preparing", fraction: 0.374 }), 'upload.progress.preparing{"percent":37}');
	assert.match(uploadStageLabel(t, { phase: "sending", fraction: 0.6, doneBytes: 4.2 * MB, totalBytes: 11.5 * MB }), /^upload\.progress\.sendingBytes\{"done":".+","total":".+"\}$/);
	assert.equal(uploadStageLabel(t, { phase: "finishing", fraction: 0.99 }), "upload.progress.finishing");
	assert.equal(uploadStageLabel(t, { fraction: 0.5 }), 'upload.progress.uploading{"percent":50}');
});

test("progress label: all 12 locales have the new keys with their placeholders", async () => {
	const { readFile, readdir } = await import("node:fs/promises");
	const dir = new URL("../src/ui/i18n/locales/", import.meta.url);
	const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
	assert.equal(files.length, 12);
	for (const f of files) {
		const p = JSON.parse(await readFile(new URL(f, dir), "utf8")).upload.progress;
		assert.match(p.preparing, /\{\{percent\}\}/, f);
		assert.match(p.sendingBytes, /\{\{done\}\}.*\{\{total\}\}/, f);
		assert.ok(p.finishing?.length > 0, f);
	}
});

// ---------- 2. Подготовка: хеши в воркере, без второго чтения ----------

test("chunk-sealer: same chunk digests and blob sha256 as the old main-thread algorithm", async () => {
	const fileKey = crypto.getRandomValues(new Uint8Array(32));
	const data = crypto.getRandomValues(new Uint8Array(3000));
	const chunk = 1024;
	const sealer = createChunkSealer();
	const old = [];
	const sealed = [];
	for (let i = 0, start = 0; start < data.length; i++, start += chunk) {
		const slice = data.subarray(start, Math.min(data.length, start + chunk));
		const s = await sealer.seal(new Blob([slice]), fileKey, i);
		sealed.push(s);
		assert.deepEqual(await decryptChunk(s.cipher, fileKey, i), slice);
		old.push(s.cipher);
		assert.equal(s.digest, bytesToHex(sha256(s.cipher)));
	}
	const whole = new Uint8Array(old.reduce((n, c) => n + c.length, 0));
	let o = 0;
	for (const c of old) (whole.set(c, o), (o += c.length));
	assert.equal(sealer.finish(), bytesToHex(sha256(whole)));
	await assert.rejects(() => sealer.seal(new Uint8Array(1), fileKey, 3), /завершён/);
});

test("chunk-sealer: out-of-order chunk is refused (blob hash is cumulative)", async () => {
	const sealer = createChunkSealer(async (b) => b);
	await assert.rejects(() => sealer.seal(new Uint8Array(1), null, 1), /вне очереди/);
});

test("image preview is built from the File itself (no extra arrayBuffer read)", async () => {
	const prev = { cib: globalThis.createImageBitmap, oc: globalThis.OffscreenCanvas };
	let got = null;
	globalThis.createImageBitmap = async (src) => ((got = src), { width: 1280, height: 640, close() {} });
	globalThis.OffscreenCanvas = class {
		constructor(w, h) { this.w = w; this.h = h; }
		getContext() { return { drawImage() {} }; }
		async convertToBlob() { return new Blob([new Uint8Array([1, 2, 3])]); }
	};
	try {
		let reads = 0;
		const file = new Blob([new Uint8Array(10)], { type: "image/png" });
		const orig = file.arrayBuffer.bind(file);
		file.arrayBuffer = () => (reads++, orig());
		const out = await createImagePreviewBytes(file, "image/png");
		assert.equal(got, file);
		assert.equal(reads, 0);
		assert.equal(out.width, 640);
		assert.equal(out.height, 320);
	} finally {
		globalThis.createImageBitmap = prev.cib;
		globalThis.OffscreenCanvas = prev.oc;
	}
});

// ---------- 3. Свой кэш отправителя ----------

function fakeBlossom() {
	const store = new Map();
	const gets = [];
	const fetchImpl = async (url, opts = {}) => {
		if (opts.method === "PUT") {
			const body = opts.body instanceof Uint8Array ? opts.body : new Uint8Array(await opts.body.arrayBuffer());
			const digest = bytesToHex(sha256(body));
			store.set(digest, body);
			return { ok: true, status: 200, json: async () => ({ sha256: digest, size: body.length }), text: async () => "" };
		}
		if (opts.method === "HEAD") return { ok: true, status: 200, headers: { get: () => null }, text: async () => "" };
		gets.push(url + (opts.headers?.Range ? ` ${opts.headers.Range}` : ""));
		const digest = url.split("/").at(-1);
		const bytes = store.get(digest);
		if (!bytes) return { ok: false, status: 404, text: async () => "not found" };
		const m = /bytes=(\d+)-(\d+)/.exec(opts.headers?.Range ?? "");
		const slice = m ? bytes.subarray(Number(m[1]), Number(m[2]) + 1) : bytes;
		return { ok: true, status: m ? 206 : 200, arrayBuffer: async () => slice.slice().buffer };
	};
	return { fetchImpl, store, gets };
}

function fakeFile(bytes, type = "video/mp4") {
	return new Blob([bytes], { type });
}

beforeEach(async () => {
	clearManifestCache();
	setFilesBlobsOwner("sender-pubkey");
	await db.table("files_blobs").clear();
});

test("seed: after putFileStreaming the sender reads its own file with zero network GETs", async () => {
	const server = fakeBlossom();
	const original = crypto.getRandomValues(new Uint8Array(5000));
	const { manifest, manifestDigest, fileKey } = await putFileStreaming(fakeFile(original), {
		name: "v.mp4", mime: "video/mp4", chunkSize: 1024, serverUrl: "https://blossom.test", privateKey: PRIV, fetchImpl: server.fetchImpl, encryptChunk,
	});
	const n = manifest.chunks.length;
	const ns = manifest.blobs[0];
	for (let i = 0; i < n; i++) assert.ok(await getCachedCipherChunk(ns, i), `chunk ${i} seeded`);
	server.gets.length = 0;
	const sameManifest = await getManifest(manifestDigest, { serverUrl: "https://blossom.test", fetchImpl: server.fetchImpl });
	assert.equal(sameManifest.blobs[0], manifest.blobs[0]);
	const back = await getRange(sameManifest, fileKey, 0, original.length, { serverUrl: "https://blossom.test", fetchImpl: server.fetchImpl });
	assert.deepEqual(new Uint8Array(back), original);
	assert.deepEqual(server.gets, [], "no re-download of own upload");
});

test("seed: putStream (small files/voice) seeds too", async () => {
	const server = fakeBlossom();
	const original = crypto.getRandomValues(new Uint8Array(2100));
	const { manifest } = await putStream(original, { name: "a.ogg", mime: "audio/ogg", chunkSize: 1024, serverUrl: "https://blossom.test", privateKey: PRIV, fetchImpl: server.fetchImpl });
	await new Promise((r) => setTimeout(r, 20));
	for (let i = 0; i < manifest.chunks.length; i++) assert.ok(await getCachedCipherChunk(manifest.blobSha256, i));
});

test("seed: a read during the write waits for it; oversize and logged-out are skipped", async () => {
	const parts = [new Blob([new Uint8Array([1, 2, 3])]), new Uint8Array([4, 5])];
	const writing = seedCipherChunks("d1", parts);
	const read = await getCachedCipherChunk("d1", 1); // сразу, до завершения записи
	assert.deepEqual(Array.from(read), [4, 5]);
	assert.equal(await writing, true);

	const huge = [{ size: SEED_MAX_BYTES + 1, arrayBuffer: async () => { throw new Error("must not read"); } }];
	assert.equal(await seedCipherChunks("d2", huge), false);

	setFilesBlobsOwner(null);
	assert.equal(await seedCipherChunks("d3", parts), false);
});
