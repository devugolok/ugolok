import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { generateFileKey, encryptChunk, decryptChunk } from "./crypto.js";
import { planChunks, rangeToChunks } from "./manifest.js";
import { uploadBlob, downloadBlob, downloadBlobRange, checkUploadRequirements } from "./blob.js";
import { getCachedCipherChunk, putCachedCipherChunk, seedCipherChunks } from "./blob-cache.js";
import { DomainError } from "../errors.js";
import { resolveReadServers, sanitizeServerHint } from "./servers.js";
import { refusalFromRequirements, toDomainRefusal } from "../uploads/quota.js";
import { blossomThroughput, coalesceBytesFor, runConcurrencyFor } from "./range-throughput.js";

export const DEFAULT_CHUNK_SIZE = 256 * 1024; // 256 КБ, ALGO.MD §9.2 — рекомендация, не замер
const GET_RANGE_CONCURRENCY = 6;

// Экспортирован (MEDIA-PERF-TZ.md §5.1) — player-session.js::readRange раньше
// грузил чанки ОДНОГО Range-окна последовательно (for+await), в отличие от
// этого файла; теперь переиспользует тот же пул, вместо второй реализации.
export async function mapPool(items, limit, fn) {
	const result = new Array(items.length);
	let next = 0;
	async function worker() {
		while (true) {
			const idx = next++;
			if (idx >= items.length) return;
			result[idx] = await fn(items[idx], idx);
		}
	}
	const n = Math.min(limit, items.length);
	if (n === 0) return result;
	await Promise.all(Array.from({ length: n }, () => worker()));
	return result;
}

// bytes — Uint8Array целиком в памяти. Потоковое чтение File/ReadableStream —
// следующий проход (замечено ALGO.MD §9.3: "файл целиком в память не читается
// никогда" — здесь это НЕ соблюдено буквально для v0.1 первого прохода;
// явно фиксирую как сужение, не как решённое требование НФ-бюджета И2).
// fileKey — необязательный оверрайд (этап 53 И6, задача 6.6b): файлы
// ВНУТРИ доли шифруются ключом, ПРОИЗВОДНЫМ от subtreeKey (share.js/
// move-routing.js), не случайным — иначе получатель не смог бы
// независимо его пересчитать. Без оверрайда — поведение НЕ меняется
// (случайный ключ, как раньше).
// signal — необязательный AbortSignal (§7 TASK.md: "прогресс и отмена для
// загрузки... без индикатора это выглядит как зависание") — проверяется
// МЕЖДУ чанками шифрования (дёшево прервать на границе, не насильно
// посреди одного чанка) и пробрасывается в fetch (uploadBlob) — отмена
// во время самой сетевой передачи тоже срабатывает, тем же AbortError,
// что и стандартный fetch.
export async function putStream(
	bytes,
	{ name, mime, chunkSize = DEFAULT_CHUNK_SIZE, onProgress, serverUrl, privateKey, fetchImpl, fileKey: overrideFileKey, signal, timeoutMs, retries, backoffMs, expirationSec } = {},
) {
	const fileKey = overrideFileKey ?? generateFileKey();
	const size = bytes.length;
	const { count, lastChunkSize } = planChunks(size, chunkSize);

	const chunkDigests = new Array(count);
	const cipherParts = new Array(count);
	let encrypted = 0;
	await mapPool([...Array(count).keys()], GET_RANGE_CONCURRENCY, (i) => {
		if (signal?.aborted) throw new DOMException("Загрузка отменена", "AbortError");
		const start = i * chunkSize;
		const end = i === count - 1 ? start + lastChunkSize : start + chunkSize;
		const cipherChunk = encryptChunk(bytes.subarray(start, end), fileKey, i);
		chunkDigests[i] = bytesToHex(sha256(cipherChunk));
		cipherParts[i] = cipherChunk;
		encrypted += 1;
		onProgress?.({ phase: "encrypt", chunksDone: encrypted, chunksTotal: count });
	});
	const fullCiphertext = concatBytes(...cipherParts);
	const blobSha256Local = bytesToHex(sha256(fullCiphertext));
	const uploadOptions = { ...(fetchImpl ? { fetchImpl } : {}), signal, timeoutMs, retries, backoffMs, expirationSec };
	const requirements = await checkUploadRequirements(serverUrl, { sha256Hex: blobSha256Local, mime, size: fullCiphertext.length }, privateKey, uploadOptions);
	if (!requirements.ok) {
		// ТЗ-04: машинная причина отказа (квота/размер/только чтение) -> понятная ошибка, а не «сервер отклонил»
		const refusal = refusalFromRequirements(requirements, fullCiphertext.length, name);
		if (refusal) throw refusal;
		const detail = requirements.status ? ' (' + requirements.status + (requirements.reason ? ': ' + requirements.reason : '') + ')' : '';
		throw new DomainError('Blossom-сервер отклонил файл' + detail, 'errors.blossomRejectedFile', { detail });
	}
	let uploadResponse;
	try {
		uploadResponse = await uploadBlob(serverUrl, fullCiphertext, blobSha256Local, privateKey, {
			...uploadOptions,
			onUploadProgress: onProgress ? ({ loaded, total }) => onProgress({ phase: "upload", bytesSent: loaded, bytesTotal: total ?? fullCiphertext.length }) : undefined,
		});
	} catch (err) {
		throw toDomainRefusal(err, { name, sizeBytes: fullCiphertext.length }); // гонка: HEAD прошёл, а к PUT остаток кончился — тот же понятный отказ
	}
	onProgress?.({ phase: "manifest" });

	// keyId — непрозрачная ССЫЛКА (§4.1 MATH.md: "Manifest.keyId : KeyId"), не
	// сырой ключ — сырой fileKey возвращается ОТДЕЛЬНЫМ полем, персистентность/
	// обёртка ключа (share.js, И6) вне ответственности content.js.
	const manifest = {
		v: 1, // один блоб на файл. Порции по отдельному блобу — манифест v2 (stream-upload.js).
		size,
		chunkSize,
		chunks: chunkDigests,
		keyId: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
		mime,
		name,
		blobSha256: uploadResponse.sha256,
		// ТЗ-05 §4: куда залит контент — подсказка чтения на другом сервере (необязательное поле).
		...(sanitizeServerHint(serverUrl).length > 0 ? { servers: sanitizeServerHint(serverUrl) } : {}),
	};
	const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
	const manifestDigest = bytesToHex(sha256(manifestBytes));
	await uploadBlob(serverUrl, manifestBytes, manifestDigest, privateKey, uploadOptions);
	if (uploadResponse.sha256 === blobSha256Local) seedUploadedFile({ manifest, manifestDigest, parts: cipherParts });

	// ТЗ-03: список залитых блобов (для журнала загрузок) — аддитивно, остальные поля прежние.
	const blobs = [
		{ role: "content", hash: uploadResponse.sha256, size: fullCiphertext.length },
		{ role: "manifest", hash: manifestDigest, size: manifestBytes.length },
	];
	return { manifest, manifestDigest, fileKey, size, blobs };
}

// AUDIT-EGOROD E4. Версия формата манифеста. Раньше поля версии не было, и любое
// изменение геометрии чанков (MEDIA-PERF-TZ-6 §7) пришлось бы распознавать «по
// отсутствию полей». Теперь новые манифесты несут v, а старые (без v) читаются
// как версия 1 навсегда — файлы, уже лежащие на Blossom, не перезаливаются.
// Клиент, встретивший версию новее известной, отказывает ЧЕСТНО (иначе битое
// видео вместо ошибки — «ошибка на единицу не ловится глазами»).
export const MANIFEST_VERSION = 2;

export function assertManifestSupported(manifest) {
	const v = manifest.v ?? 1;
	if (!Number.isInteger(v) || v > MANIFEST_VERSION) {
		throw new DomainError("Манифест создан более новой версией приложения", "errors.manifestTooNew");
	}
}

// v2 — каждый чанк своим блобом (blobs[i]). v1 и манифест без поля v — один blobSha256.
export function isSplitManifest(manifest) {
	return (manifest?.v ?? 1) >= 2 && Array.isArray(manifest?.blobs);
}

// Ключ локального кэша шифротекста. У v1 это адрес единственного блоба.
// У v2 отдельного общего блоба нет: пространство имён — адрес первого куска
// (уникален, файл шифруется случайным ключом). Это не адрес «всего файла» на сервере.
export function cipherNamespace(manifest) {
	if (isSplitManifest(manifest)) return manifest.blobs[0] || "";
	return manifest?.blobSha256;
}

// Блобы содержимого, которые надо стереть вместе с файлом. Манифест сюда не входит.
export function contentBlobHashes(manifest) {
	if (isSplitManifest(manifest)) return manifest.blobs.filter(Boolean);
	return manifest?.blobSha256 ? [manifest.blobSha256] : [];
}

const MANIFEST_CACHE_MAX = 64;
const manifestCache = new Map();

export function clearManifestCache() {
	manifestCache.clear();
	cipherRam.clear();
}

function rememberManifest(manifestDigest, manifest) {
	if (manifestCache.has(manifestDigest)) manifestCache.delete(manifestDigest);
	else if (manifestCache.size >= MANIFEST_CACHE_MAX) manifestCache.delete(manifestCache.keys().next().value);
	manifestCache.set(manifestDigest, manifest);
}

// После успешной заливки: манифест — в память, шифротекст — в постоянный кэш
// (blob-cache.js::seedCipherChunks), чтобы собственный пузырь отправителя не
// качал файл обратно. Возвращает промис записи (тесты ждут; отправка — нет).
export function seedUploadedFile({ manifest, manifestDigest, parts }) {
	if (!manifest || !manifestDigest) return Promise.resolve(false);
	rememberManifest(manifestDigest, manifest);
	if (!parts?.length) return Promise.resolve(true);
	return seedCipherChunks(cipherNamespace(manifest), parts);
}

export async function getManifest(manifestDigest, { serverUrl, fetchImpl, priority } = {}) {
	const cached = manifestCache.get(manifestDigest);
	if (cached) return cached;
	const options = { ...(fetchImpl ? { fetchImpl } : {}), ...(priority !== undefined ? { priority } : {}) };
	// Манифест — маленький (единицы-десятки КБ даже на гигабайтный файл,
	// ALGO.MD §9.4), полный GET оправдан, Range здесь не нужен.
	const bytes = await downloadBlob(serverUrl, manifestDigest, options);
	const actualDigest = bytesToHex(sha256(bytes));
	if (actualDigest !== manifestDigest) {
		throw new DomainError("Blossom-сервер вернул подменённый манифест (digest не совпадает)", "errors.blossomManifestTampered");
	}
	const manifest = JSON.parse(new TextDecoder().decode(bytes));
	assertManifestSupported(manifest);
	if (manifestCache.size >= MANIFEST_CACHE_MAX) {
		const oldest = manifestCache.keys().next().value;
		manifestCache.delete(oldest);
	}
	manifestCache.set(manifestDigest, manifest);
	return manifest;
}

const AEAD_TAG_BYTES = 16; // ChaCha20-Poly1305 — тег фиксированной длины на чанк

// Смещение чанка i В ШИФРОТЕКСТЕ (не в исходном файле!) — каждый чанк несёт
// СВОЙ тег аутентификации (+16 байт), поэтому байтовые offset'ы в блобе НЕ
// совпадают с offset'ами в plaintext. Нашёл сам при реализации (не было явно
// в TASK.md/MATH.md/ALGO.MD) — до фикса Range указывал бы не туда начиная
// со второго чанка, тихо возвращая испорченные байты.
function cipherChunkOffset(i, chunkSize) {
	return i * (chunkSize + AEAD_TAG_BYTES);
}

function cipherChunkLength(manifest, chunkIndex) {
	const count = manifest.chunks.length;
	const lastChunkSize = manifest.size - (count - 1) * manifest.chunkSize;
	const plainChunkSize = chunkIndex === count - 1 ? lastChunkSize : manifest.chunkSize;
	return plainChunkSize + AEAD_TAG_BYTES;
}

const cipherRam = new Map(); // `${blobSha256}:${chunkIndex}` -> ciphertext

function cipherRamKey(digest, chunkIndex) {
	return `${digest}:${chunkIndex}`;
}

const CIPHER_RAM_BUDGET = 32 * 1024 * 1024;

function evictCipherRam() {
	let total = 0;
	for (const v of cipherRam.values()) total += v.length;
	while (total > CIPHER_RAM_BUDGET && cipherRam.size > 1) {
		const first = cipherRam.keys().next().value;
		total -= cipherRam.get(first).length;
		cipherRam.delete(first);
	}
}

function rememberCipherChunk(digest, chunkIndex, ciphertext) {
	const key = cipherRamKey(digest, chunkIndex);
	if (cipherRam.has(key)) cipherRam.delete(key);
	cipherRam.set(key, ciphertext);
	evictCipherRam();
	putCachedCipherChunk(digest, chunkIndex, ciphertext);
}

function assertChunkDigest(manifest, chunkIndex, cipherChunk) {
	const actualDigest = bytesToHex(sha256(cipherChunk));
	if (actualDigest !== manifest.chunks[chunkIndex]) {
		throw new DomainError(`Blossom-сервер вернул подменённый чанк ${chunkIndex} (digest не совпадает)`, "errors.blossomChunkTampered", { chunkIndex });
	}
}

// Один чанк ЦЕЛИКОМ, расшифрованный (CONTRACTS.md, этап 53 И4, задача 4.3) —
// единица кэширования плеера (chunk-cache.js), в отличие от getRange ниже,
// который отдаёт произвольный байтовый диапазон. Вынесено аддитивно из
// getRange (было инлайном в цикле) — та же арифметика cipherChunkOffset,
// DRY по ALGO.MD §0 ("ошибка на единицу даёт битое видео и не ловится
// глазами" — не дублировать в двух местах).
// trace — необязательный объект perf-trace.js (MEDIA-PERF-TZ.md §3.2): сеть и
// расшифровка мерятся ОТДЕЛЬНО (mark("net", ms) / mark("decrypt", ms)), плюс
// счётчик фактических HTTP-запросов (count("requests")) — на параллельном
// пуле (getRange/mapPool) несколько чанков меряются одновременно, поэтому
// накопительная сумма в mark(phase, ms), не последовательная дельта.
export async function getChunk(manifest, fileKey, chunkIndex, { serverUrl, fetchImpl, trace, priority } = {}) {
	const options = { ...(fetchImpl ? { fetchImpl } : {}), ...(priority !== undefined ? { priority } : {}) };
	const cipherChunk = await obtainCipherChunk(manifest, chunkIndex, { serverUrl, options, trace });
	// Расшифровка — у каждого вызывающего своя, вне реестра (MEDIA-PERF-TZ-6.md
	// §6): fileKey одного блоба может различаться (перезаливка под ключом доли),
	// а общий plaintext-буфер сделал бы владение байтами неочевидным.
	const decStart = trace ? nowMs() : 0;
	const plain = decryptChunk(cipherChunk, fileKey, chunkIndex);
	if (trace) trace.mark("decrypt", nowMs() - decStart);
	return plain;
}

// MEDIA-PERF-TZ-6.md §6. Реестр чанков «в полёте»: ключ тот же, что у
// cipherRam, значение — промис ШИФРОТЕКСТА. Дубли давали prefetch плеера,
// несколько потребителей одного файла и два независимых пула
// (getRange/player-session); очередь §2 лишь ограничивала параллелизм, но
// честно выполняла оба запроса. Запись снимается и при успехе, и при отказе:
// закэшированный отказ навсегда ломал бы чанк до перезагрузки вкладки.
// Известное ограничение: приоритет очереди у объединённого запроса — того, кто
// пришёл первым. Если PREVIEW уже отдал запрос в blossomQueue, а тот же чанк
// потом понадобился PLAYER, плеер ждёт низкоприоритетный запрос: перепланировать
// отданное нельзя без переделки очереди. Размен осознанный — дубль стоил бы
// слота и полного тела чанка, а тут проигрыш только в задержке.
const chunkInflight = new Map(); // cipherRamKey -> Promise<Uint8Array>
// cipherRamKey -> promote(priority) склейки, которая везёт этот чанк и ещё стоит
// в очереди (blossomQueue onQueued). Плеер, дошедший до чанка из упреждения
// (PRIORITY.AHEAD), поднимает её до PLAYER — иначе ждал бы за превью и прочим.
const chunkPromote = new Map();

function promoteInflight(ramKey, priority) {
	if (priority === undefined) return;
	chunkPromote.get(ramKey)?.(priority);
}

function obtainCipherChunk(manifest, chunkIndex, { serverUrl, options, trace }) {
	const ramKey = cipherRamKey(cipherNamespace(manifest), chunkIndex);
	const inflight = chunkInflight.get(ramKey);
	if (inflight) {
		trace?.count("dedup");
		promoteInflight(ramKey, options?.priority);
		return inflight;
	}
	const promise = fetchCipherChunk(manifest, chunkIndex, ramKey, { serverUrl, options, trace });
	chunkInflight.set(ramKey, promise);
	// Снятие — обработчиком, зарегистрированным ДО обработчиков ожидающих:
	// к моменту, когда они проснутся, записи уже нет, и повтор после отказа
	// снова идёт в сеть. Проверка на тождество — на случай, если запись успели
	// заменить.
	const clear = () => {
		if (chunkInflight.get(ramKey) === promise) chunkInflight.delete(ramKey);
	};
	promise.then(clear, clear);
	return promise;
}

async function fetchCipherChunk(manifest, chunkIndex, ramKey, { serverUrl, options, trace }) {
	const ns = cipherNamespace(manifest);
	let cipherChunk = cipherRam.get(ramKey);
	if (cipherChunk) {
		cipherRam.delete(ramKey);
		cipherRam.set(ramKey, cipherChunk);
	} else {
		cipherChunk = await getCachedCipherChunk(ns, chunkIndex);
		if (cipherChunk) {
			if (cipherRam.has(ramKey)) cipherRam.delete(ramKey);
			cipherRam.set(ramKey, cipherChunk);
			evictCipherRam();
		}
	}
	if (!cipherChunk) {
		// v2: блоб куска равен самому куску, Range с нуля. Сервер держит в памяти
		// этот блоб, а не весь файл. v1: смещение внутри единственного блоба.
		const split = isSplitManifest(manifest);
		const hash = split ? manifest.blobs[chunkIndex] : manifest.blobSha256;
		const cipherStart = split ? 0 : cipherChunkOffset(chunkIndex, manifest.chunkSize);
		const cipherEnd = cipherStart + cipherChunkLength(manifest, chunkIndex) - 1;
		const netStart = trace ? nowMs() : 0;
		cipherChunk = await downloadBlobRange(resolveReadServers(manifest.servers, serverUrl), hash, cipherStart, cipherEnd, options);
		if (trace) {
			trace.mark("net", nowMs() - netStart);
			// Только у владельца запроса: счётчик обязан показывать число
			// реальных HTTP-запросов (по нему §0 мерил нагрузку).
			trace.count("requests");
		}
		assertChunkDigest(manifest, chunkIndex, cipherChunk);
		rememberCipherChunk(ns, chunkIndex, cipherChunk);
	} else {
		assertChunkDigest(manifest, chunkIndex, cipherChunk);
	}
	return cipherChunk;
}

// Склейка запросов. Замер на проде (2026-10-11, файл 16 МБ, 8 параллельно):
// 244 Range-GET по 64 КБ — 19.8 с, 16 запросов по 1 МБ — 4.3 с. Время
// уходит на накладные расходы КАЖДОГО запроса (~0.4 с), а не на байты.
// Поэтому соседние недостающие чанки качаются одним Range до ~1 МБ и
// режутся на месте; каждый чанк по-прежнему проверяется по своему digest
// (assertChunkDigest), шифрование и формат блоба не меняются.
export const COALESCE_BYTES = 1024 * 1024;
const RUN_CONCURRENCY = 6;

// Группы подряд идущих индексов, каждая — не больше COALESCE_BYTES
// шифротекста (одиночный чанк крупнее предела — сам по себе группа).
export function coalesceRuns(manifest, indices, maxBytes = COALESCE_BYTES) {
	const runs = [];
	let run = null;
	let runBytes = 0;
	for (const i of indices) {
		const len = cipherChunkLength(manifest, i);
		if (run && i === run[run.length - 1] + 1 && runBytes + len <= maxBytes) {
			run.push(i);
			runBytes += len;
		} else {
			run = [i];
			runBytes = len;
			runs.push(run);
		}
	}
	return runs;
}

// Заранее занимает реестр «в полёте» для всех чанков indices, которых нет ни
// в памяти, ни уже в полёте, и качает недостающие склеенными диапазонами.
// Вызывающий потом берёт чанки обычным getChunk — тот найдёт промис в
// реестре (тот же механизм дедупликации, что для prefetch плеера).
// Синхронная часть — только регистрация промисов: два одновременных вызова
// с пересекающимися indices не закажут один чанк дважды.
// Возвращает промис, который разрешается, когда все заказанные здесь чанки
// получены или отвергнуты (никогда не отклоняется) — фоновой докачке нужно
// знать, когда файл готов, остальным вызывающим не нужно.
// Склейка качается ПОТОКОМ: каждый чанк отдаётся ожидающим (getChunk/плеер),
// как только его байты пришли и digest сошёлся, — не после всей склейки (замер
// 2026-10-21: склейка 1 МБ на канале ~60 КБ/с шла 17–20 с, и всё это время
// плеер не получал ни одного чанка). Размер склейки и число одновременных —
// по замеру канала (range-throughput.js): на медленном 256 КБ и по одной.
export function prefetchCipherChunks(manifest, indices, { serverUrl, fetchImpl, trace, priority } = {}) {
	const ns = cipherNamespace(manifest);
	const own = [];
	for (const i of indices) {
		const ramKey = cipherRamKey(ns, i);
		if (cipherRam.has(ramKey)) continue;
		if (chunkInflight.has(ramKey)) {
			promoteInflight(ramKey, priority);
			continue;
		}
		let resolve;
		let reject;
		const promise = new Promise((res, rej) => {
			resolve = res;
			reject = rej;
		});
		promise.catch(() => {}); // отказ увидит тот, кто ждёт getChunk; здесь — не «необработанный»
		chunkInflight.set(ramKey, promise);
		const clear = () => {
			if (chunkInflight.get(ramKey) === promise) chunkInflight.delete(ramKey);
		};
		promise.then(clear, clear);
		own.push({ index: i, ramKey, resolve, reject, settled: false });
	}
	if (own.length === 0) return Promise.resolve();
	const options = { ...(fetchImpl ? { fetchImpl } : {}), ...(priority !== undefined ? { priority } : {}) };
	const byIndex = new Map(own.map((o) => [o.index, o]));
	const settle = (o, err, chunk) => {
		if (o.settled) return;
		o.settled = true;
		chunkPromote.delete(o.ramKey);
		if (err) o.reject(err);
		else o.resolve(chunk);
	};
	return (async () => {
		// Сначала постоянный кэш: найденное в IndexedDB в сеть не идёт.
		const missing = [];
		await Promise.all(
			own.map(async (o) => {
				const cached = await getCachedCipherChunk(ns, o.index).catch(() => null);
				if (!cached) {
					missing.push(o.index);
					return;
				}
				try {
					assertChunkDigest(manifest, o.index, cached);
					if (cipherRam.has(o.ramKey)) cipherRam.delete(o.ramKey);
					cipherRam.set(o.ramKey, cached);
					evictCipherRam();
					settle(o, null, cached);
				} catch {
					missing.push(o.index); // испорченная запись кэша — качаем заново
				}
			}),
		);
		missing.sort((a, b) => a - b);
		const speed = blossomThroughput.estimate();
		// v2: соседние куски лежат в разных блобах, один Range их не склеит.
		// Каждый запрос — свой блоб размером с кусок (сервер грузит его целиком).
		if (isSplitManifest(manifest)) {
			await mapPool(missing, runConcurrencyFor(speed, RUN_CONCURRENCY), async (index) => {
				const o = byIndex.get(index);
				const len = cipherChunkLength(manifest, index);
				try {
					const netStart = trace ? nowMs() : 0;
					const bytes = await downloadBlobRange(resolveReadServers(manifest.servers, serverUrl), manifest.blobs[index], 0, len - 1, options);
					if (trace) {
						trace.mark("net", nowMs() - netStart);
						trace.count("requests");
					}
					if (bytes.length !== len) {
						throw new DomainError(`Blossom вернул ${bytes.length} байт вместо ${len} для чанка ${index}`, "errors.blossomChunkTampered", { chunkIndex: index });
					}
					assertChunkDigest(manifest, index, bytes);
					rememberCipherChunk(ns, index, bytes);
					settle(o, null, bytes);
				} catch (err) {
					settle(o, err);
				}
			});
			return;
		}
		const runs = coalesceRuns(manifest, missing, coalesceBytesFor(speed));
		await mapPool(runs, runConcurrencyFor(speed, RUN_CONCURRENCY), async (run) => {
			const first = run[0];
			const start = cipherChunkOffset(first, manifest.chunkSize);
			const lengths = run.map((i) => cipherChunkLength(manifest, i));
			const ends = [];
			let acc = 0;
			for (const len of lengths) ends.push((acc += len));
			const total = acc;
			let next = 0; // первый ещё не отданный чанк склейки
			const deliver = (received, buffer) => {
				while (next < run.length && received >= ends[next]) {
					const i = run[next];
					const o = byIndex.get(i);
					const chunk = buffer.slice(ends[next] - lengths[next], ends[next]);
					next++;
					try {
						assertChunkDigest(manifest, i, chunk);
						rememberCipherChunk(ns, i, chunk);
						settle(o, null, chunk);
					} catch (err) {
						settle(o, err);
					}
				}
			};
			try {
				const netStart = trace ? nowMs() : 0;
				const bytes = await downloadBlobRange(resolveReadServers(manifest.servers, serverUrl), manifest.blobSha256, start, start + total - 1, {
					...options,
					onData: deliver,
					onQueued: (handle) => {
						for (const i of run) {
							const o = byIndex.get(i);
							if (!o.settled) chunkPromote.set(o.ramKey, (p) => handle.promote(p));
						}
					},
				});
				if (trace) {
					trace.mark("net", nowMs() - netStart);
					trace.count("requests");
				}
				if (bytes.length !== total) {
					throw new DomainError(`Blossom вернул ${bytes.length} байт вместо ${total} для чанков ${first}…${run[run.length - 1]}`, "errors.blossomChunkTampered", { chunkIndex: first });
				}
				deliver(bytes.length, bytes);
			} catch (err) {
				for (const i of run) settle(byIndex.get(i), err);
				return;
			}
		});
	})().catch((err) => {
		for (const o of own) settle(o, err);
	});
}

function nowMs() {
	return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

// start/end — байтовый диапазон В ИСХОДНОМ (расшифрованном) файле,
// end ИСКЛЮЧАЮЩИЙ (как rangeToChunks). Возвращает ровно запрошенные байты,
// не чанк(и) целиком.
// onProgress — MEDIA-PERF-TZ.md §6.3: фолбэк без SW-controller (media-url.js)
// качает видео/аудио ЦЕЛИКОМ этим путём — раньше единственный статус был
// неопределённый "Загрузка…"; теперь на каждый завершённый чанк отдаём
// {chunksDone, chunksTotal, bytesDone, bytesTotal}, UI считает процент сам
// (порядок завершения чанков в пуле не гарантирован — bytesDone копится по
// ФАКТУ завершения, не по индексу, поэтому не строго монотонно приближается
// к 100% по чанку N, но общий процент всё равно растёт корректно).
export async function getRange(manifest, fileKey, start, end, opts = {}) {
	const { onProgress, trace } = opts;
	const count = manifest.chunks.length;
	const lastChunkSize = manifest.size - (count - 1) * manifest.chunkSize;
	const { firstIdx, lastIdx, skipHead, skipTail } = rangeToChunks(start, end - start, {
		chunkSize: manifest.chunkSize,
		count,
		lastChunkSize,
	});

	const indices = [];
	for (let i = firstIdx; i <= lastIdx; i++) indices.push(i);
	const chunksTotal = indices.length;
	const bytesTotal = end - start;
	let chunksDone = 0;
	let bytesDone = 0;
	prefetchCipherChunks(manifest, indices, opts);
	const decryptedChunks = await mapPool(indices, GET_RANGE_CONCURRENCY, async (i) => {
		const bytes = await getChunk(manifest, fileKey, i, opts);
		chunksDone += 1;
		bytesDone += bytes.length;
		onProgress?.({ phase: "download", chunksDone, chunksTotal, bytesDone: Math.min(bytesDone, bytesTotal), bytesTotal });
		return bytes;
	});
	trace?.count("chunks", chunksTotal);

	const joined = concatBytes(...decryptedChunks);
	const tailCut = skipTail > 0 ? joined.length - skipTail : joined.length;
	return joined.subarray(skipHead, tailCut);
}
