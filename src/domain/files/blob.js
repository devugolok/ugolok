// Blossom-доступ для раздела «Файлы» — обёртка над уже существующим
// core/transport/blossom-client.js (CONTRACTS.md, этап 53, задача 2.2:
// "перенос... без изменения поведения" — put/get не переписаны заново,
// переиспользованы как есть) + НОВОЕ: Range-GET для чтения отдельного
// чанка (нужен content.getRange/плееру, П-4 подтвердил живым запросом,
// что Blossom-сервер проекта отвечает 206 на Range).
import {
	uploadBlob as rawUploadBlob,
	downloadBlob as blossomDownloadBlob,
	deleteBlob,
	checkUploadRequirements,
	withRetry,
	combineSignals,
	isRetryableStatus,
	isNetworkError,
} from "../../core/transport/blossom-client.js";
import { blossomQueue, PRIORITY } from "../../core/transport/blossom-queue.js";
import { beginBlossomUpload } from "../../core/transport/blossom-activity.js";
import { blossomThroughput } from "./range-throughput.js";

export { deleteBlob, checkUploadRequirements, PRIORITY };

// Та же заливка, что blossom-client.js, плюс отметка «идёт передача» для индикатора
// статуса сервисов (blossom-activity.js).
export async function uploadBlob(...args) {
	const end = beginBlossomUpload();
	try {
		return await rawUploadBlob(...args);
	} finally {
		end();
	}
}

// MEDIA-PERF-TZ-5.md §5 — таймаут чтения. Числа — предложение ТЗ, не замер:
// пол 8 с (манифест/маленький чанк), потолок 60 с, скорость запаса 4 КиБ/с.
export const READ_TIMEOUT_FLOOR_MS = 8_000;
export const READ_TIMEOUT_CEIL_MS = 60_000;
export const READ_TIMEOUT_BYTES_PER_SEC = 4096;

export function resolveReadTimeoutMs(bytes) {
	const sized = Math.ceil(Math.max(0, bytes) / READ_TIMEOUT_BYTES_PER_SEC) * 1000;
	return Math.min(READ_TIMEOUT_CEIL_MS, Math.max(READ_TIMEOUT_FLOOR_MS, sized));
}

function readError(code, message, status) {
	const err = new Error(message);
	err.code = code;
	if (status != null) err.status = status;
	return err;
}

function isRetryableReadError(err) {
	if (err?.name === "AbortError") return false;
	return isNetworkError(err) || isRetryableStatus(err?.status);
}

function stripTrailingSlash(url) {
	return url.endsWith("/") ? url.slice(0, -1) : url;
}

// ТЗ-05 §5 — перебор адресов при чтении. serverUrl — строка ИЛИ упорядоченный список
// (readCandidates). Простой обход по порядку, без «здоровья серверов» и параллельных
// попыток. Успешный адрес запоминается на время сессии для этого хеша, чтобы остальные
// диапазонные запросы того же видео не начинали обход заново.
const rememberedServer = new Map();

export function resetRememberedServers() {
	rememberedServer.clear();
}

function candidateList(serverUrl, sha256Hex) {
	const list = (Array.isArray(serverUrl) ? serverUrl : [serverUrl]).filter((u) => typeof u === "string" && u);
	const remembered = rememberedServer.get(sha256Hex);
	if (remembered && list.includes(remembered)) return [remembered, ...list.filter((u) => u !== remembered)];
	return list;
}

// 404 — блоба здесь нет; 401/403 — нет доступа; сетевая ошибка/таймаут — сервер недоступен;
// 5xx (после повторов того же адреса) — сервер не справился. Всё это — «пробуем следующий».
function shouldTryNext(err) {
	if (err?.name === "AbortError") return false;
	if (isNetworkError(err) || err?.code === "network-failed" || err?.code === "range-stalled") return true;
	const status = err?.status;
	return status === 404 || status === 401 || status === 403 || (typeof status === "number" && status >= 500);
}

async function firstWorking(serverUrl, sha256Hex, attempt) {
	const candidates = candidateList(serverUrl, sha256Hex);
	if (candidates.length === 0) throw readError("network-failed", "Адрес хранилища не задан");
	let lastError = null;
	let transientError = null;
	for (const url of candidates) {
		try {
			const result = await attempt(url);
			rememberedServer.set(sha256Hex, url);
			return result;
		} catch (err) {
			if (!shouldTryNext(err)) throw err;
			lastError = err;
			// Блоб мог быть на сервере, который временно не отвечает: такой отказ важнее
			// «404» с соседнего — иначе клиент решит, что файла нет вовсе.
			if (err?.status == null || err.status >= 500) transientError = err;
		}
	}
	throw transientError ?? lastError;
}

// MEDIA-PERF-TZ-5.md §2 — единственная точка внедрения общей очереди: обе
// функции ЧТЕНИЯ (эта и downloadBlob ниже) заворачиваются в
// blossomQueue.schedule; заливка/удаление (uploadBlob/deleteBlob) в очередь
// НЕ попадают — идут собственным темпом, смешивать не нужно. priority по
// умолчанию PRIORITY.PREVIEW — самый безопасный низший (превью/миниатюры не
// должны случайно перехватить приоритет у плеера просто потому, что кто-то
// забыл его передать).
//
// start/end — включительно, байтовые смещения В БЛОБЕ (шифротексте), как в
// HTTP Range (RFC 7233), не в исходном файле — пересчёт исходное->блоб
// делает content.js через manifest.js.
// Тело читается ПОТОКОМ (response.body.getReader): onData(received) зовётся на
// каждую порцию, content.js отдаёт плееру каждый чанк, как только его байты
// пришли, а не после всей склейки. Срок — два: до заголовков (timeoutMs, как
// раньше) и простой ТЕЛА (READ_IDLE_TIMEOUT_MS без единого байта). Раньше был
// один общий срок на запрос (до 60 с): на медленном канале (замер 2026-10-21,
// ~60 КБ/с) живой, но не успевший ответ обрывался и качался заново с нуля —
// в журнале Caddy это пары одинаковых Range, первый оборван на 430–460 КБ.
// Теперь сбой посреди тела продолжает с полученного места (Range from+received),
// а попытки, которые принесли байты, не тратят лимит повторов.
export const READ_IDLE_TIMEOUT_MS = 15_000;

function stalledError(message) {
	const err = readError("range-stalled", message);
	err.retryable = true;
	return err;
}

export async function downloadBlobRange(serverUrl, sha256Hex, start, end, options = {}) {
	const {
		priority = PRIORITY.PREVIEW,
		signal,
		fetchImpl = globalThis.fetch,
		retries = 2,
		backoffMs = 500,
		timeoutMs,
		idleTimeoutMs = READ_IDLE_TIMEOUT_MS,
		onData,
		onQueued,
	} = options;
	const expectedBytes = Math.max(0, end - start + 1);
	const timeout = timeoutMs ?? resolveReadTimeoutMs(expectedBytes);
	let buffer = null; // выделяется на первом потоковом ответе
	let received = 0;

	async function attemptOnce(baseUrl) {
		const url = `${stripTrailingSlash(baseUrl)}/${sha256Hex}`;
		const from = start + received;
		const ctl = new AbortController();
		let timedOut = null;
		let timer = setTimeout(() => {
			timedOut = "timeout";
			ctl.abort();
		}, timeout);
		const arm = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				timedOut = "idle";
				ctl.abort();
			}, idleTimeoutMs);
		};
		const onOuterAbort = () => ctl.abort(signal.reason);
		if (signal) {
			if (signal.aborted) throw new DOMException("Отменено", "AbortError");
			signal.addEventListener("abort", onOuterAbort, { once: true });
		}
		try {
			const response = await fetchImpl(url, { headers: { Range: `bytes=${from}-${end}` }, signal: ctl.signal });
			if (response.status !== 206) {
				// 4xx не повторяем (ТЗ §5). 502/503/504 — транзиентные, бросаем
				// с .status, withRetry подхватит. 200 вместо 206 — громкий отказ
				// (П-4 CONTRACTS.md), не «скачать всё».
				throw readError("network-failed", `Blossom Range GET не поддержан (ожидался 206, получен ${response.status}) для ${sha256Hex}`, response.status);
			}
			const reader = typeof response.body?.getReader === "function" ? response.body.getReader() : null;
			if (!reader) {
				const bytes = new Uint8Array(await response.arrayBuffer());
				if (received === 0) {
					onData?.(bytes.length, bytes);
					return bytes;
				}
				buffer.set(bytes.subarray(0, expectedBytes - received), received);
				received = Math.min(expectedBytes, received + bytes.length);
				onData?.(received, buffer);
				return buffer;
			}
			if (!buffer) buffer = new Uint8Array(expectedBytes);
			for (;;) {
				arm();
				const { done, value } = await reader.read();
				if (done) break;
				if (received + value.length > expectedBytes) {
					try {
						reader.cancel();
					} catch {}
					throw readError("network-failed", `Blossom вернул больше байт, чем запрошено (${sha256Hex} ${start}-${end})`);
				}
				buffer.set(value, received);
				received += value.length;
				blossomThroughput.note(value.length);
				onData?.(received, buffer);
			}
			if (received < expectedBytes) throw stalledError(`Blossom оборвал тело на ${received} из ${expectedBytes} байт`);
			return buffer;
		} catch (err) {
			if (signal?.aborted) throw new DOMException("Отменено", "AbortError");
			if (timedOut) throw stalledError(timedOut === "idle" ? `Blossom: ${idleTimeoutMs} мс без данных` : `Blossom: нет ответа за ${timeout} мс`);
			throw err;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onOuterAbort);
		}
	}

	return blossomQueue.schedule(
		priority,
		() =>
			firstWorking(serverUrl, sha256Hex, async (baseUrl) => {
				let failures = 0;
				for (;;) {
					const before = received;
					try {
						return await attemptOnce(baseUrl);
					} catch (err) {
						if (err?.name === "AbortError") throw err;
						const progressed = received > before;
						if (!progressed) failures += 1;
						if (!(err?.retryable || isRetryableReadError(err)) || failures > retries) throw err;
						if (!progressed) await new Promise((r) => setTimeout(r, backoffMs * 2 ** (failures - 1)));
					}
				}
			}),
		{ signal, onQueued },
	);
}

// getManifest (маленький, но блокирует всё дальнейшее) — тот же принцип:
// обёртка над blossom-client.js::downloadBlob, priority по умолчанию PREVIEW.
export async function downloadBlob(serverUrl, sha256Hex, options = {}) {
	const { priority = PRIORITY.PREVIEW, signal, retries = 2, backoffMs = 500, timeoutMs, ...rest } = options;
	const timeout = timeoutMs ?? READ_TIMEOUT_FLOOR_MS;
	return blossomQueue.schedule(
		priority,
		() =>
			firstWorking(serverUrl, sha256Hex, (baseUrl) =>
				withRetry(
					async () => {
						try {
							return await blossomDownloadBlob(baseUrl, sha256Hex, {
								...rest,
								signal: combineSignals(signal, timeout),
							});
						} catch (err) {
							if (err?.status == null) {
								const m = /failed: (\d+)/.exec(err?.message);
								if (m) err.status = Number(m[1]);
							}
							if (isRetryableStatus(err?.status) || isNetworkError(err)) err.code = "network-failed";
							throw err;
						}
					},
					{ retries, backoffMs, isRetryable: isRetryableReadError },
				),
			),
		{ signal },
	);
}
