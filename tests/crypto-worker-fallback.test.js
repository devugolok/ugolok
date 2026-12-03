// Запасной путь при отказе crypto-воркера (старые WebView).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readTransportSource } from "./helpers/transport-source.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { putFileStreaming, _resetWorkerSealerForTests } from "../src/domain/files/stream-upload.js";
import { createChunkSealer } from "../src/domain/files/chunk-sealer.js";
import { getRange, clearManifestCache } from "../src/domain/files/content.js";

const PRIV = new Uint8Array(32).fill(7);

function blossom() {
	const store = new Map();
	const fetchImpl = async (url, opts = {}) => {
		if (opts.method === "PUT") {
			const body = opts.body instanceof Uint8Array ? opts.body : new Uint8Array(await opts.body.arrayBuffer());
			const d = bytesToHex(sha256(body));
			store.set(d, body);
			return { ok: true, status: 200, json: async () => ({ sha256: d, size: body.length }), text: async () => "" };
		}
		if (opts.method === "HEAD") return { ok: true, status: 200, headers: { get: () => null }, text: async () => "" };
		const bytes = store.get(url.split("/").at(-1));
		if (!bytes) return { ok: false, status: 404, text: async () => "" };
		const m = /bytes=(\d+)-(\d+)/.exec(opts.headers?.Range ?? "");
		const slice = m ? bytes.subarray(Number(m[1]), Number(m[2]) + 1) : bytes;
		return { ok: true, status: m ? 206 : 200, arrayBuffer: async () => slice.slice().buffer };
	};
	return { fetchImpl };
}

async function roundTrip(loader) {
	const b = blossom();
	const original = crypto.getRandomValues(new Uint8Array(3000));
	const out = await putFileStreaming(new Blob([original]), { name: "x.bin", mime: "application/octet-stream", chunkSize: 1024, serverUrl: "https://b.test", privateKey: PRIV, fetchImpl: b.fetchImpl, _loadWorkerSealer: loader });
	clearManifestCache();
	const back = await getRange(out.manifest, out.fileKey, 0, original.length, { serverUrl: "https://b.test", fetchImpl: b.fetchImpl });
	assert.deepEqual(new Uint8Array(back), original);
	return out;
}

beforeEach(() => _resetWorkerSealerForTests());

test("воркер не создаётся — заливка идёт в главном потоке, второй раз воркер не пробуем", async () => {
	let tries = 0;
	await roundTrip(async () => {
		tries++;
		throw new Error("Worker is not defined");
	});
	await roundTrip(async () => {
		tries++;
		throw new Error("не должен вызываться");
	});
	assert.equal(tries, 1);
});

test("воркер падает посреди файла — заливка повторяется в главном потоке, результат корректный", async () => {
	let opened = 0;
	await roundTrip(async () => {
		opened++;
		const inner = createChunkSealer();
		return {
			seal: async (slice, key, i) => {
				if (i === 1) throw new Error("DataCloneError");
				return inner.seal(slice, key, i);
			},
			finish: () => inner.finish(),
			drop() {},
		};
	});
	assert.equal(opened, 1);
});

test("исправный воркер используется как обычно", async () => {
	let sealed = 0;
	await roundTrip(async () => {
		const inner = createChunkSealer();
		return { seal: (s, k, i) => (sealed++, inner.seal(s, k, i)), finish: () => inner.finish(), drop() {} };
	});
	assert.equal(sealed, 3);
});

test("transport: воркер проверки подписей не создался — подключение продолжается без него", () => {
	const src = readTransportSource();
	assert.match(src, /try \{\s*cryptoWorker = new CryptoWorker\(\);\s*api = Comlink\.wrap\(cryptoWorker\);\s*\} catch/);
	assert.match(src, /createResilientVerify\(api \? \(events\) => api\.batchVerify\(events\) : null, verifySignature/);
});
