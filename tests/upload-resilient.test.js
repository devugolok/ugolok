import { test } from "node:test";
import assert from "node:assert/strict";
import { checkMachine } from "../src/core/fsm/check.js";
import { step } from "../src/core/fsm/fsm.js";
import { UPLOAD_MACHINE, initialUploadContext, classifyUploadError, retryDelayMs, UPLOAD_MAX_RETRIES } from "../src/domain/uploads/upload-machine.js";
import { uploadFileResilient } from "../src/domain/uploads/resilient-upload.js";
import { putFileStreaming, sealFileForUpload, uploadSealedFile } from "../src/domain/files/stream-upload.js";
import { DomainError } from "../src/domain/errors.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Автоповтор загрузки при обрывах связи (2026-10-22): автомат на движке core/fsm, без XState.

test("таблица автомата: все состояния достижимы, тупиков и «забытых» событий нет", () => {
	assert.deepEqual(checkMachine(UPLOAD_MACHINE), []);
});

test("временный отказ → waiting, пока попытки не кончились; потом failed", () => {
	const ctx = initialUploadContext({ maxRetries: 2 });
	const go = (state, ev, p) => {
		const r = step(UPLOAD_MACHINE, state, ev, p, ctx);
		r.candidate?.action?.(ctx, p);
		return r.to;
	};
	assert.equal(go("uploading", "TRANSIENT"), "waiting");
	assert.equal(ctx.delayMs, retryDelayMs(1));
	assert.equal(go("waiting", "RETRY"), "uploading");
	assert.equal(go("uploading", "TRANSIENT"), "waiting");
	assert.equal(go("waiting", "RETRY"), "uploading");
	assert.equal(go("uploading", "TRANSIENT"), "failed", "третий обрыв при maxRetries=2 — окончательно");
});

test("без сети RETRY не срабатывает; осмысленный отказ — сразу failed; CANCEL отовсюду", () => {
	const ctx = { ...initialUploadContext(), offline: true };
	assert.equal(step(UPLOAD_MACHINE, "waiting", "RETRY", {}, ctx).kind, "ignored");
	assert.equal(step(UPLOAD_MACHINE, "uploading", "FATAL", {}, ctx).to, "failed");
	for (const s of ["queued", "sealing", "uploading", "waiting"]) assert.equal(step(UPLOAD_MACHINE, s, "CANCEL", {}, ctx).to, "cancelled");
	assert.equal(step(UPLOAD_MACHINE, "done", "CANCEL", {}, ctx).kind, "ignored");
});

test("классификация ошибок: обрыв/таймаут/502 — повтор; квота/4xx/500 — нет; отмена — отмена", () => {
	assert.equal(classifyUploadError(new TypeError("Failed to fetch")), "transient");
	assert.equal(classifyUploadError(new DOMException("timeout", "AbortError")), "transient");
	assert.equal(classifyUploadError(Object.assign(new Error("x"), { status: 503 })), "transient");
	assert.equal(classifyUploadError(Object.assign(new Error("x"), { code: "network-failed" })), "transient");
	assert.equal(classifyUploadError(new DomainError("квота", "errors.quotaExceeded")), "fatal");
	assert.equal(classifyUploadError(Object.assign(new Error("x"), { status: 413 })), "fatal");
	assert.equal(classifyUploadError(Object.assign(new Error("x"), { status: 500 })), "fatal");
	assert.equal(classifyUploadError(new TypeError("x"), { userAborted: true }), "cancel");
});

const fastPolicy = { delays: [5, 10, 20], maxRetries: 3 };
const net = (online = true) => {
	const subs = new Set();
	const n = {
		online,
		isOnline: () => n.online,
		subscribe: (on, off) => {
			const s = { on, off };
			subs.add(s);
			return () => subs.delete(s);
		},
		goOnline: () => ((n.online = true), subs.forEach((s) => s.on())),
		goOffline: () => ((n.online = false), subs.forEach((s) => s.off())),
		subscribers: () => subs.size,
	};
	return n;
};

test("обрыв посреди заливки: файл шифруется ОДИН раз, заливка повторяется сама и проходит", async () => {
	let seals = 0;
	let uploads = 0;
	const states = [];
	const network = net();
	const result = await uploadFileResilient(
		{ size: 1 },
		{},
		{
			network,
			policy: fastPolicy,
			seal: async () => ((seals += 1), { sealed: true }),
			upload: async () => {
				uploads += 1;
				if (uploads < 3) throw new TypeError("Failed to fetch");
				return { manifestDigest: "m" };
			},
			onState: (s) => states.push(s.state),
		},
	);
	assert.deepEqual(result, { manifestDigest: "m" });
	assert.equal(seals, 1, "повтор не шифрует заново");
	assert.equal(uploads, 3);
	assert.deepEqual(states, ["sealing", "uploading", "waiting", "uploading", "waiting", "uploading", "done"]);
	assert.equal(network.subscribers(), 0, "подписка на сеть снята");
});

test("попытки кончились — ошибка наружу, состояние failed", async () => {
	const states = [];
	await assert.rejects(
		uploadFileResilient({ size: 1 }, {}, { network: net(), policy: { delays: [1], maxRetries: 2 }, seal: async () => ({}), upload: async () => Promise.reject(new TypeError("down")), onState: (s) => states.push(s.state) }),
		TypeError,
	);
	assert.equal(states.at(-1), "failed");
	assert.equal(states.filter((s) => s === "waiting").length, 2);
});

test("осмысленный отказ (квота) не повторяется", async () => {
	let uploads = 0;
	await assert.rejects(
		uploadFileResilient({ size: 1 }, {}, { network: net(), policy: fastPolicy, seal: async () => ({}), upload: async () => ((uploads += 1), Promise.reject(new DomainError("квота", "errors.quotaExceeded"))) }),
		/квота/,
	);
	assert.equal(uploads, 1);
});

test("нет сети: ждём её появления, попытка при этом не тратится; потом продолжаем", async () => {
	const network = net(true);
	let uploads = 0;
	const states = [];
	const p = uploadFileResilient(
		{ size: 1 },
		{},
		{
			network,
			policy: { delays: [5], maxRetries: 1 },
			seal: async () => ({}),
			upload: async () => {
				uploads += 1;
				if (uploads === 1) {
					network.goOffline();
					throw new TypeError("offline");
				}
				return "ok";
			},
			onState: (s) => states.push(`${s.state}${s.offline ? "/offline" : ""}`),
		},
	);
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(uploads, 1, "пока сети нет — не пробуем");
	assert.equal(states.at(-1), "waiting/offline");
	network.goOnline();
	assert.equal(await p, "ok");
	assert.equal(uploads, 2);
});

test("«Отменить» во время ожидания повтора — сразу AbortError, без новой попытки", async () => {
	const controller = new AbortController();
	let uploads = 0;
	const states = [];
	const p = uploadFileResilient(
		{ size: 1 },
		{ signal: controller.signal },
		{ network: net(), policy: { delays: [60_000], maxRetries: 3 }, seal: async () => ({}), upload: async () => ((uploads += 1), Promise.reject(new TypeError("down"))), onState: (s) => states.push(s.state) },
	);
	await new Promise((r) => setTimeout(r, 10));
	controller.abort();
	await assert.rejects(p, (e) => e.name === "AbortError");
	assert.equal(uploads, 1);
	assert.equal(states.at(-1), "cancelled");
});

// Настоящие фазы stream-upload: обрыв на манифесте — блоб содержимого заново не отправляется.
function fakeBlossom({ failManifestPuts = 0, failContentOnceAt = 0 } = {}) {
	const store = new Map();
	const puts = [];
	let manifestFails = failManifestPuts;
	let contentSeen = 0;
	let contentFailAt = failContentOnceAt;
	const fetchImpl = async (url, opts = {}) => {
		if (opts.method === "HEAD") return { ok: true, status: 200, headers: { get: () => null } };
		if (opts.method === "PUT") {
			const body = new Uint8Array(await new Response(opts.body).arrayBuffer());
			const digest = bytesToHex(sha256(body));
			const isManifest = body[0] === 0x7b; // "{"
			puts.push(isManifest ? "manifest" : "content");
			if (!isManifest) {
				contentSeen += 1;
				if (contentFailAt > 0 && contentSeen === contentFailAt) {
					contentFailAt = 0;
					throw new TypeError("Failed to fetch");
				}
			}
			if (isManifest && manifestFails > 0) {
				manifestFails -= 1;
				throw new TypeError("Failed to fetch");
			}
			store.set(digest, body);
			return { ok: true, status: 200, json: async () => ({ sha256: digest, size: body.length }), text: async () => "", headers: { get: () => null } };
		}
		return { ok: false, status: 404, text: async () => "" };
	};
	return { fetchImpl, puts, store };
}

const encryptChunk = (chunk) => new Uint8Array([...chunk, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const commonOpts = (fetchImpl) => ({ name: "a.bin", mime: "application/octet-stream", serverUrl: "https://b.test", privateKey: new Uint8Array(32).fill(3), fetchImpl, encryptChunk, retries: 0, backoffMs: 1 });

test("фазы: putFileStreaming = sealFileForUpload + uploadSealedFile (тот же результат)", async () => {
	const { fetchImpl } = fakeBlossom();
	const file = new Blob([new Uint8Array(300).fill(5)]);
	const fileKey = new Uint8Array(32).fill(7);
	const a = await putFileStreaming(file, { ...commonOpts(fetchImpl), fileKey, chunkSize: 100 });
	const sealed = await sealFileForUpload(file, { ...commonOpts(fetchImpl), fileKey, chunkSize: 100 });
	const b = await uploadSealedFile(sealed, { ...commonOpts(fetchImpl), fileKey });
	assert.deepEqual(a.manifest.chunks, b.manifest.chunks);
	assert.deepEqual(a.manifest.blobs, b.manifest.blobs);
});

test("обрыв на манифесте: при повторе блоб содержимого заново не заливается", async () => {
	const { fetchImpl, puts } = fakeBlossom({ failManifestPuts: 1 });
	const file = new Blob([new Uint8Array(300).fill(9)]);
	const result = await uploadFileResilient(file, { ...commonOpts(fetchImpl), chunkSize: 100 }, { network: net(), policy: fastPolicy });
	assert.ok(result.manifestDigest);
	// 300 байт при куске 100 — три PUT содержимого, манифест падает один раз и доезжает со второй попытки.
	assert.deepEqual(puts, ["content", "content", "content", "manifest", "manifest"]);
});

test("обрыв посреди файла: повтор с первого непринятого куска, принятый заново не шлётся", async () => {
	const { fetchImpl, puts, store } = fakeBlossom({ failContentOnceAt: 2 });
	const file = new Blob([new Uint8Array(300).fill(9)]);
	const result = await uploadFileResilient(file, { ...commonOpts(fetchImpl), chunkSize: 100 }, { network: net(), policy: fastPolicy });
	assert.equal(result.manifest.v, 2);
	assert.equal(result.manifest.blobs.length, 3);
	// Кусок 1 — один PUT, кусок 2 — обрыв и повтор, кусок 3 — один PUT, манифест один раз.
	// Полный повтор файла дал бы пять PUT содержимого.
	assert.deepEqual(puts, ["content", "content", "content", "content", "manifest"]);
	for (const hash of result.manifest.blobs) assert.ok(store.has(hash));
});

test("отмена после первого куска стирает его с сервера", async () => {
	const deleted = [];
	const blossom = fakeBlossom();
	const controller = new AbortController();
	let seals = 0;
	const fetchImpl = async (url, opts = {}) => {
		if (opts.method === "DELETE") {
			const hash = url.split("/").at(-1);
			deleted.push(hash);
			blossom.store.delete(hash);
			return { ok: true, status: 200, text: async () => "" };
		}
		return blossom.fetchImpl(url, opts);
	};
	await assert.rejects(
		() =>
			uploadFileResilient(
				new Blob([new Uint8Array(250).fill(1)]),
				{
					...commonOpts(fetchImpl),
					chunkSize: 100,
					signal: controller.signal,
					encryptChunk: async (chunk) => {
						seals += 1;
						if (seals === 2) controller.abort();
						return encryptChunk(chunk);
					},
				},
				{ network: net(), policy: fastPolicy },
			),
		(err) => err.name === "AbortError",
	);
	assert.equal(deleted.length, 1);
	assert.equal(blossom.store.size, 0);
});

test("сервер временно не ответил на проверку места (503) — это повтор, а не «сервер отклонил файл»", async () => {
	let heads = 0;
	const { fetchImpl: base } = fakeBlossom();
	const fetchImpl = async (url, opts = {}) => {
		if (opts.method === "HEAD" && ++heads === 1) return { ok: false, status: 503, headers: { get: () => null } };
		return base(url, opts);
	};
	const result = await uploadFileResilient(new Blob([new Uint8Array(10)]), commonOpts(fetchImpl), { network: net(), policy: fastPolicy });
	assert.ok(result.manifestDigest);
	assert.equal(heads, 2);
});

test("UPLOAD_MAX_RETRIES по умолчанию — несколько попыток с растущей паузой", () => {
	assert.ok(UPLOAD_MAX_RETRIES >= 5);
	assert.ok(retryDelayMs(2) > retryDelayMs(1));
	assert.equal(retryDelayMs(99), retryDelayMs(UPLOAD_MAX_RETRIES));
});
