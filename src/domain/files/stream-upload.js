// Медиа-подсистема, этап C — потоковая загрузка. putStream (content.js) читает
// bytes целиком и кладёт один блоб (манифест v1). putFileStreaming режет файл
// на порции UPLOAD_PIECE_BYTES и каждую отправляет своим PUT (манифест v2):
// в памяти только текущий кусок, после обрыва повтор идёт с первого
// непринятого, а не с нуля.
import { sha256 } from "@noble/hashes/sha2.js";
import { createChunkSealer } from "./chunk-sealer.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { encryptChunk as defaultEncryptChunk, generateFileKey } from "./crypto.js";
import { planChunks } from "./manifest.js";
import { seedUploadedFile } from "./content.js";
import { sanitizeServerHint } from "./servers.js";
import { uploadBlob, checkUploadRequirements, deleteBlob } from "./blob.js";
import { putCachedCipherChunk, SEED_MAX_BYTES } from "./blob-cache.js";
import { isRetryableStatus } from "../../core/transport/blossom-client.js";
import { UPLOAD_PIECE_BYTES } from "../media/upload-plan.js";
import { createThumbnailQueue } from "./thumbnail-queue.js";
import { DomainError } from "../errors.js";
import { refusalFromRequirements, toDomainRefusal } from "../uploads/quota.js";

const AEAD_TAG_BYTES = 16;
// Дольше, чем таймаут одного куска 2 МиБ (запас 8 КиБ/с ≈ 4 мин), короче,
// чем «забыли вкладку навсегда». Запись обновляется перед каждым PUT.
const PENDING_STALE_MS = 20 * 60 * 1000;
const PENDING_KEY = "ugolok:pending-chunk-blobs";
let pendingStorageOverride = null;
// Живая заливка этой вкладки. Уборка её не трогает, даже если запись в списке
// старше 20 минут: обрыв может висеть без сети дольше, и соседний файл не должен
// стереть уже принятые куски. После закрытия вкладки множества нет — это сироты.
const activePendingIds = new Set();

export function _setPendingStorageForTests(storage) {
	pendingStorageOverride = storage;
}

export function _clearActivePendingForTests() {
	activePendingIds.clear();
}

// Импорт "?worker&inline" понимает только vite — под node --test (никакого
// vite в рантайме тестов) резолвер падает буквально при ЗАГРУЗКЕ модуля
// (проверено: не при вызове функции, раньше). Значит грузить его можно
// ТОЛЬКО лениво, изнутри функции, и только когда реально нужно шифровать
// чанк по умолчанию (тесты подставляют свой encryptChunk и сюда не заходят).
// По умолчанию весь сеанс (чтение среза, шифрование, оба SHA-256) — в
// crypto.worker.js; подставленный encryptChunk (тесты) — тот же chunk-sealer.js
// в главном потоке.
//
// Запасной путь (старые WebView, 2026-10-21): воркер может не создаться (CSP,
// нет blob-воркеров), упасть или молча не отвечать — у Comlink-вызова нет
// таймаута. Тогда тот же chunk-sealer.js в главном потоке (медленнее, но заливка
// идёт), а воркер до конца вкладки больше не пробуем.
export const WORKER_SEALER_OPEN_TIMEOUT_MS = 5_000;
export const WORKER_SEAL_TIMEOUT_MS = 30_000;
let workerSealerBroken = false;

export function _resetWorkerSealerForTests() {
	workerSealerBroken = false;
}

function withTimeout(promise, ms, what) {
	let timer;
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`crypto-worker: ${what} — нет ответа за ${ms} мс`)), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

const defaultLoadWorkerSealer = async () => (await import("./stream-crypto-worker.js")).openWorkerSealer();

async function openSealer(encryptChunk, loadWorkerSealer = defaultLoadWorkerSealer) {
	if (encryptChunk) return { sealer: createChunkSealer(encryptChunk), remote: false };
	if (!workerSealerBroken) {
		try {
			const remote = await withTimeout(Promise.resolve().then(loadWorkerSealer), WORKER_SEALER_OPEN_TIMEOUT_MS, "открытие");
			return {
				remote: true,
				sealer: {
					seal: (slice, key, index) => withTimeout(remote.seal(slice, key, index), WORKER_SEAL_TIMEOUT_MS, `чанк ${index}`),
					finish: () => withTimeout(Promise.resolve().then(() => remote.finish()), WORKER_SEAL_TIMEOUT_MS, "завершение"),
					drop: () => {
						try {
							Promise.resolve(remote.drop?.()).catch(() => {});
						} catch {
							// воркер уже мёртв
						}
					},
				},
			};
		} catch (err) {
			workerSealerBroken = true;
			console.warn("putFileStreaming: crypto-воркер недоступен, шифрую в главном потоке", err?.message ?? err);
		}
	}
	return { sealer: createChunkSealer(), remote: false };
}

function abortError() {
	return new DOMException("Загрузка отменена", "AbortError");
}

function pendingStore() {
	if (pendingStorageOverride) return pendingStorageOverride;
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}

function readPending() {
	try {
		const raw = pendingStore()?.getItem(PENDING_KEY);
		const list = raw ? JSON.parse(raw) : [];
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}

function writePending(list) {
	try {
		pendingStore()?.setItem(PENDING_KEY, JSON.stringify(list.slice(-20)));
	} catch {
		// приватная вкладка — уборка сирот только в этом сеансе
	}
}

function touchPending(sealed, serverUrl) {
	if (!serverUrl || sealed.manifestUploaded) return;
	if (!sealed.pendingId) sealed.pendingId = bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
	activePendingIds.add(sealed.pendingId);
	// Хеши копим, а не заменяем. Кусок, чей PUT сервер уже принял, а ответ до
	// клиента не дошёл, из accepted пропадает — адрес всё равно нужен уборке.
	const current = (sealed.accepted || []).filter(Boolean).map((piece) => piece.hash);
	const prev = readPending().find((row) => row.id === sealed.pendingId);
	const hashes = [...new Set([...(prev?.hashes || []), ...current].filter(Boolean))];
	const list = readPending().filter((row) => row.id !== sealed.pendingId);
	list.push({ id: sealed.pendingId, server: serverUrl, hashes, at: Date.now() });
	writePending(list);
}

function forgetPending(sealed) {
	if (!sealed?.pendingId) return;
	activePendingIds.delete(sealed.pendingId);
	writePending(readPending().filter((row) => row.id !== sealed.pendingId));
}

// 404 — блоба уже нет. Сеть и 502/503/504 — попробовать уборку ещё раз.
// Прочий отказ (чужой ключ, 4xx) повторно не лечится: запись не должна жить вечно.
function deleteOutcome(err) {
	const msg = String(err?.message ?? "");
	if (err?.status === 404 || /failed: 404\b/.test(msg)) return "gone";
	if (err?.name === "TypeError" || err?.code === "network-failed") return "later";
	if (err?.status === 502 || err?.status === 503 || err?.status === 504 || /failed: 50[234]\b/.test(msg)) return "later";
	return "drop";
}

async function tryDeleteBlob(server, hash, privateKey, fetchImpl) {
	try {
		await deleteBlob(server, hash, privateKey, fetchImpl ? { fetchImpl } : {});
		return "gone";
	} catch (err) {
		return deleteOutcome(err);
	}
}

function hashesOf(sealed) {
	const fromMemory = (sealed?.accepted || []).filter(Boolean).map((piece) => piece.hash);
	const fromStore = readPending().find((row) => row.id === sealed?.pendingId)?.hashes || [];
	return [...new Set([...fromMemory, ...fromStore].filter(Boolean))];
}

// Оставить в списке только то, что не удалось стереть. at не сдвигаем:
// следующая уборка не ждёт ещё 20 минут.
function keepPending(sealed, serverUrl, hashes) {
	if (!sealed?.pendingId || hashes.length === 0) {
		forgetPending(sealed);
		return;
	}
	const prev = readPending().find((row) => row.id === sealed.pendingId);
	const list = readPending().filter((row) => row.id !== sealed.pendingId);
	list.push({ id: sealed.pendingId, server: serverUrl || prev?.server, hashes, at: prev?.at ?? Date.now() });
	writePending(list);
}

// Куски, чей манифест так и не появился: стираем с сервера. Живая заливка
// обновляет at и в эту выборку не попадает. Сетевой сбой удаление не забывает.
export async function sweepStaleChunks({ privateKey, fetchImpl, now = Date.now() } = {}) {
	if (!privateKey) return;
	const stale = readPending().filter((row) => !activePendingIds.has(row.id) && now - Number(row.at) > PENDING_STALE_MS);
	if (stale.length === 0) return;
	const kept = [];
	for (const row of stale) {
		const left = [];
		for (const hash of row.hashes || []) {
			if ((await tryDeleteBlob(row.server, hash, privateKey, fetchImpl)) === "later") left.push(hash);
		}
		if (left.length > 0) kept.push({ ...row, hashes: left });
	}
	const drop = new Set(stale.map((row) => row.id));
	writePending([...readPending().filter((row) => !drop.has(row.id)), ...kept]);
}

// Отказ или отмена после части заливки. Повтор (resilient-upload) это не вызывает:
// принятые куски остаются и докачка продолжается.
export async function discardPendingChunks(sealed, { serverUrl, privateKey, fetchImpl } = {}) {
	if (!sealed || sealed.manifestUploaded) return;
	const hashes = hashesOf(sealed);
	const left = [];
	for (const hash of hashes) {
		if ((await tryDeleteBlob(serverUrl, hash, privateKey, fetchImpl)) === "later") left.push(hash);
	}
	keepPending(sealed, serverUrl, left);
	// Заливка кончилась: оставшиеся хеши — сироты, их можно стереть по сроку.
	if (sealed.pendingId) activePendingIds.delete(sealed.pendingId);
	if (Array.isArray(sealed.accepted)) sealed.accepted = sealed.accepted.map(() => null);
}

// file — File | Blob (нужны .size и .slice()). sealFileForUpload сети не трогает
// и шифротекст не копит: только план. uploadSealedFile шлёт кусок за куском.
// Повтор после обрыва (resilient-upload.js) вызывает upload ещё раз с тем же
// объектом: уже принятые куски не отправляются заново.
export async function putFileStreaming(file, options = {}) {
	const sealed = await sealFileForUpload(file, options);
	try {
		return await uploadSealedFile(sealed, options);
	} catch (err) {
		await discardPendingChunks(sealed, options);
		throw err;
	}
}

export async function sealFileForUpload(file, { chunkSize, signal, fileKey: overrideFileKey } = {}) {
	if (signal?.aborted) throw abortError();
	const fileKey = overrideFileKey ?? generateFileKey();
	const size = file.size;
	const cSize = chunkSize > 0 ? chunkSize : UPLOAD_PIECE_BYTES;
	const { count, lastChunkSize } = planChunks(size, cSize);
	return {
		file,
		fileKey,
		size,
		cSize,
		count,
		lastChunkSize,
		accepted: Array.from({ length: count }, () => null),
		requirementsChecked: false,
		manifestUploaded: false,
	};
}

// Сервер не ответил (0/502/503/504) — временный отказ, не «сервер отклонил файл»: со status,
// чтобы автоповтор (resilient-upload.js) отличал его от осмысленного отказа.
function transientServerError(status) {
	const err = new Error("Blossom-сервер временно не ответил (" + status + ")");
	err.status = status;
	err.code = "network-failed";
	return err;
}

function sliceBounds(sealed, index) {
	const start = index * sealed.cSize;
	const end = index === sealed.count - 1 ? start + sealed.lastChunkSize : start + sealed.cSize;
	return { start, end };
}

export async function uploadSealedFile(sealed, options = {}) {
	const { name, mime, signal, onProgress, serverUrl, privateKey, fetchImpl, timeoutMs, retries, backoffMs, expirationSec, encryptChunk, _loadWorkerSealer } = options;
	const { file, fileKey, size, count } = sealed;
	if (signal?.aborted) throw abortError();
	// Сначала освежить свою запись, потом чужие сироты. Иначе повтор после долгого
	// ожидания сети сам стирает уже принятые куски.
	if ((sealed.accepted || []).some(Boolean)) touchPending(sealed, serverUrl);
	await sweepStaleChunks({ privateKey, fetchImpl });
	const uploadOptions = { ...(fetchImpl ? { fetchImpl } : {}), signal, timeoutMs, retries, backoffMs, expirationSec };
	const cipherTotal = size + AEAD_TAG_BYTES * count;

	if (!sealed.requirementsChecked && cipherTotal > 0) {
		// Один раз на весь файл, не на кусок: квота и предел размера — про файл.
		// Хеш здесь заглушка: у файла больше нет одного адреса, проверка смотрит на длину.
		const requirements = await checkUploadRequirements(serverUrl, { sha256Hex: "0".repeat(64), mime, size: cipherTotal }, privateKey, uploadOptions);
		if (!requirements.ok) {
			const refusal = refusalFromRequirements(requirements, cipherTotal, name);
			if (refusal) throw refusal;
			if (isRetryableStatus(requirements.status)) throw transientServerError(requirements.status);
			const detail = requirements.status ? " (" + requirements.status + (requirements.reason ? ": " + requirements.reason : "") + ")" : "";
			throw new DomainError("Blossom-сервер отклонил файл" + detail, "errors.blossomRejectedFile", { detail });
		}
		sealed.requirementsChecked = true;
	}

	const sentBytes = () => sealed.accepted.reduce((sum, piece) => sum + (piece && !piece.tentative ? piece.size : 0), 0);

	async function putChunk(index, cipher, digest) {
		if (signal?.aborted) throw abortError();
		const done = sealed.accepted[index];
		if (done && !done.tentative && done.digest === digest) return;
		const already = sentBytes();
		// Хеш известен до ответа сервера: если процесс умрёт после приёма PUT,
		// уборка всё ещё знает адрес. В принятые кусок попадёт только после ответа.
		sealed.accepted[index] = { hash: digest, size: cipher.length, digest, tentative: true };
		touchPending(sealed, serverUrl);
		const body = typeof Blob !== "undefined" ? new Blob([cipher]) : cipher;
		let uploadResponse;
		try {
			uploadResponse = await uploadBlob(serverUrl, body, digest, privateKey, {
				...uploadOptions,
				onUploadProgress: onProgress ? ({ loaded }) => onProgress({ phase: "upload", bytesSent: already + (loaded || 0), bytesTotal: cipherTotal || 1 }) : undefined,
			});
		} catch (err) {
			sealed.accepted[index] = null;
			throw toDomainRefusal(err, { name, sizeBytes: cipherTotal });
		}
		if (uploadResponse?.sha256 !== digest) {
			sealed.accepted[index] = null;
			throw new DomainError("Blossom-сервер вернул другой хеш куска", "errors.blossomChunkTampered", { chunkIndex: index });
		}
		sealed.accepted[index] = { hash: digest, size: cipher.length, digest };
		touchPending(sealed, serverUrl);
		const ns = sealed.accepted[0]?.hash;
		if (ns && cipherTotal <= SEED_MAX_BYTES) {
			try {
				await putCachedCipherChunk(ns, index, cipher);
			} catch {
				// кэш отправителя — удобство, не условие заливки
			}
		}
		onProgress?.({ phase: "upload", bytesSent: sentBytes(), bytesTotal: cipherTotal || 1 });
	}

	const alreadySent = sentBytes();
	if (alreadySent > 0) onProgress?.({ phase: "upload", bytesSent: alreadySent, bytesTotal: cipherTotal || 1 });

	const missing = [];
	for (let i = 0; i < count; i++) if (!sealed.accepted[i] || sealed.accepted[i].tentative) missing.push(i);

	if (missing.length === count && count > 0) {
		// Первый проход — сеанс воркера (или главный поток, если воркер уже признан сломанным).
		// Кусок уходит в сеть сразу: массив шифротекста не копится.
		const opened = await openSealer(encryptChunk, _loadWorkerSealer);
		let sealer = opened.sealer;
		let remote = opened.remote;
		const prepStartedAt = Date.now();
		try {
			for (let i = 0; i < count; i++) {
				if (signal?.aborted) throw abortError();
				const { start, end } = sliceBounds(sealed, i);
				onProgress?.({ phase: "encrypt", chunksDone: i, chunksTotal: count, bytesDone: start, bytesTotal: size, elapsedMs: Date.now() - prepStartedAt });
				let piece;
				try {
					piece = await sealer.seal(file.slice(start, end), fileKey, i);
				} catch (err) {
					if (!remote || err?.name === "AbortError" || signal?.aborted) throw err;
					workerSealerBroken = true;
					console.warn("putFileStreaming: crypto-воркер отказал посреди файла, повторяю в главном потоке", err?.message ?? err);
					sealer.drop?.();
					sealer = createChunkSealer(encryptChunk);
					remote = false;
					i = -1;
					continue;
				}
				if (signal?.aborted) throw abortError();
				onProgress?.({ phase: "encrypt", chunksDone: i + 1, chunksTotal: count, bytesDone: end, bytesTotal: size, elapsedMs: Date.now() - prepStartedAt });
				await putChunk(i, piece.cipher, piece.digest);
			}
			await sealer.finish();
		} finally {
			sealer.drop?.();
		}
	} else if (missing.length > 0) {
		// Докачка: заново шифруется только дырка. Принятые куски в память не читаются.
		const enc = encryptChunk ?? defaultEncryptChunk;
		for (const i of missing) {
			if (signal?.aborted) throw abortError();
			const { start, end } = sliceBounds(sealed, i);
			onProgress?.({ phase: "encrypt", chunksDone: i, chunksTotal: count, bytesDone: start, bytesTotal: size });
			const plain = new Uint8Array(await file.slice(start, end).arrayBuffer());
			const cipher = new Uint8Array(await enc(plain, fileKey, i));
			onProgress?.({ phase: "encrypt", chunksDone: i + 1, chunksTotal: count, bytesDone: end, bytesTotal: size });
			await putChunk(i, cipher, bytesToHex(sha256(cipher)));
		}
	}

	if (signal?.aborted) throw abortError();
	if (!sealed.keyId) sealed.keyId = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
	if (!sealed.manifest) {
		sealed.manifest = {
			v: 2,
			size,
			chunkSize: sealed.cSize,
			chunks: sealed.accepted.map((piece) => piece.digest),
			blobs: sealed.accepted.map((piece) => piece.hash),
			keyId: sealed.keyId,
			mime,
			name,
			...(sanitizeServerHint(serverUrl).length > 0 ? { servers: sanitizeServerHint(serverUrl) } : {}),
		};
		const manifestBytes = new TextEncoder().encode(JSON.stringify(sealed.manifest));
		sealed.manifestBytes = manifestBytes;
		sealed.manifestDigest = bytesToHex(sha256(manifestBytes));
	}

	onProgress?.({ phase: "manifest" });
	if (!sealed.manifestUploaded) {
		await uploadBlob(serverUrl, sealed.manifestBytes, sealed.manifestDigest, privateKey, uploadOptions);
		sealed.manifestUploaded = true;
		forgetPending(sealed);
	}
	seedUploadedFile({ manifest: sealed.manifest, manifestDigest: sealed.manifestDigest });
	const blobs = [
		...sealed.accepted.map((piece) => ({ role: "content", hash: piece.hash, size: piece.size })),
		{ role: "manifest", hash: sealed.manifestDigest, size: sealed.manifestBytes.length },
	];
	return { manifest: sealed.manifest, manifestDigest: sealed.manifestDigest, fileKey, size, blobs };
}

// jobs: Array<{ file, options }> — options тот же объект, что putFileStreaming
// принимает вторым параметром (БЕЗ signal — общий signal ниже прокидывается
// в каждый job сам). Конвейер — DESIGN.md "Медиа-подсистема — Этап C,
// Уровень 2": стадия A (шифрование) одного файла естественно перекрывается
// со стадией B (сеть) другого при concurrency>1, переиспользуем уже
// протестированный createThumbnailQueue вместо изобретения нового
// bounded producer/consumer.
// onJobError — довесок FILES-FIX-SPEC.md §7.3/TZ-FIX-FILES-MEDIA-STATIC.md
// решение №4 ("ошибка одного файла не должна останавливать очередь
// остальных"): Promise.all ниже НЕ переписан (сохраняет форму результата —
// см. tests/stream-upload.test.js "порядок результатов = порядок jobs",
// results[i] — сырой результат putFileStreaming, не {ok,...}-обёртка) —
// он по-прежнему падает с ПЕРВОЙ ошибкой первого зафейлившегося job'а, ЭТО
// НЕ регрессия: остальные job'ы из очереди продолжают выполняться независимо
// (createThumbnailQueue не отменяет их, ошибка одного не убирает других из
// running/pending) — просто aggregate-промис их уже не дожидается. Вызывающая
// сторона (files.jsx), которой нужна сводка по КАЖДОМУ файлу, обязана
// подписаться на onJobDone/onJobError, а не полагаться на резолв целиком.
// НЕ вызываем handle.cancel() по signal'у здесь (было в первой версии) —
// createThumbnailQueue.cancel() на ЕЩЁ НЕ стартовавшем задании молча снимает
// его из очереди БЕЗ resolve/reject (сделано для превью миниатюр, files.jsx —
// там никто не ждёт ВСЕ промисы разом, повисший навсегда промис безвреден).
// Здесь вызывающая сторона МОЖЕТ ждать все jobs через onJobDone/onJobError
// (см. files.jsx) — если бы pending job молча завис, счётчик "все job'ы
// отчитались" никогда бы не дошёл до jobs.length. Достаточно проверки
// `signal?.aborted` В НАЧАЛЕ task() — задание, до которого очередь дошла
// ПОСЛЕ отмены, тут же отклоняется (ни одного байта в сеть), но КОРРЕКТНО
// settle'ится, не повисает.
// runJob(file, options, i) — чем заливать один файл (по умолчанию putFileStreaming; экран «Файлы»
// подставляет автоповтор при обрывах связи, domain/uploads/resilient-upload.js).
export async function putFilesStreaming(jobs, { concurrency = 2, signal, onJobDone, onJobError, runJob = (file, options) => putFileStreaming(file, options) } = {}) {
	const queue = createThumbnailQueue(concurrency);
	const handles = jobs.map((job, i) =>
		queue.enqueue(async () => {
			try {
				if (signal?.aborted) throw abortError();
				const result = await runJob(job.file, { ...job.options, signal }, i);
				onJobDone?.(i, result);
				return result;
			} catch (err) {
				onJobError?.(i, err);
				throw err;
			}
		}),
	);
	return Promise.all(handles.map((h) => h.promise));
}
