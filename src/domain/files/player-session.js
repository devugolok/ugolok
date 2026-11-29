// Конвейер плеера: диапазон -> чанки -> кэш/расшифровка -> склейка, плюс
// упреждающая подкачка (CONTRACTS.md/DESIGN.md, этап 53 И4, задачи 4.2/4.3).
// Пространство имён кэша — cipherNamespace(manifest): у v1 это blobSha256,
// у v2 адрес первого куска. Отдельный manifestDigest-параметр не нужен.
import { concatBytes } from "@noble/hashes/utils.js";
import { getChunk, mapPool, prefetchCipherChunks, cipherNamespace } from "./content.js";
import { rangeToChunks } from "./manifest.js";
import { startTrace } from "../media/perf-trace.js";
import { PRIORITY } from "../../core/transport/blossom-queue.js";
import { blossomThroughput, readAheadBytesFor } from "./range-throughput.js";
import { locateMoov, isMp4Family } from "../media/mp4-layout.js";

// MEDIA-PERF-TZ.md §8 п.4 — Blossom за Caddy без явного `tls alpn http/1.1`
// на blossom.<host> (в отличие от relay.<host>, где HTTP/1.1 форсирован из-за
// WS) — TLS-сайты Caddy по умолчанию отдают HTTP/2, лимит "6 соединений на
// origin" из HTTP/1.1 не действует. Та же константа, что content.js::getRange
// (GET_RANGE_CONCURRENCY) — держим оба места в одном числе намеренно, не
// экспортируем оттуда, чтобы не тянуть модуль ради одной константы.
const WINDOW_CONCURRENCY = 6;

// MEDIA-PERF-TZ.md §5.1 — было: for+await, чанки ОДНОГО Range-окна SW грузились
// строго последовательно (в отличие от content.js::getRange, который уже
// параллелит через mapPool). Для типичного chunkSizeFor() 64-256 КБ и окна
// 512 КБ это давало 2-8 последовательных HTTP round-trip'ов на КАЖДЫЙ запрос
// браузера к <video>/<audio>. Теперь — тот же mapPool, что content.js.
// Упреждающая подкачка ШИФРОТЕКСТА на ~3 МБ вперёд (замер 2026-10-20: получатель через
// VPN качал видео строго последовательными Range по ~1 МБ, ~0.55 с между ними, сервер
// отвечал за 0.01 с — время уходило на задержку каждого запроса). prefetchCipherChunks
// склеивает чанки в Range до 1 МБ и качает до RUN_CONCURRENCY параллельно, так что 2–3
// запроса идут одновременно и задержки перекрываются. Только сеть: расшифровка — когда
// плеер реально попросит чанк. Память ограничена бюджетом cipherRam (content.js).
export const READ_AHEAD_BYTES = 3 * 1024 * 1024;
// Хвост MP4 с moov после mdat (mp4-layout.js) — подкачивается сразу после
// чанка 0, но не больше этого: moov даже двухчасового ролика — единицы МБ.
export const MOOV_TAIL_MAX_BYTES = 4 * 1024 * 1024;

// Упреждение 2026-10-21: величина — по замеру канала (readAheadBytesFor: ~6 с
// приёма, 512 КБ…readAheadBytes), приоритет — PRIORITY.AHEAD, ниже окна, которое
// плеер ждёт сейчас: на медленном канале упреждение больше не отнимает полосу
// у текущей позиции, а если плеер дошёл до упреждённого чанка, ещё стоящего в
// очереди, content.js поднимает его до PLAYER.
export function createPlayerSession({ manifest, fileKey, serverUrl, cache, fetchImpl, readAheadBytes = READ_AHEAD_BYTES, throughput = blossomThroughput, moovTailMaxBytes = MOOV_TAIL_MAX_BYTES }) {
	const namespace = cipherNamespace(manifest);
	const count = manifest.chunks.length;
	const lastChunkSize = manifest.size - (count - 1) * manifest.chunkSize;
	let closed = false;
	let aheadUntil = -1; // последний индекс, уже заказанный упреждающей подкачкой
	let layoutChecked = !isMp4Family(manifest.mime);

	function currentAheadChunks() {
		if (!(readAheadBytes > 0)) return 0;
		const bytes = readAheadBytesFor(throughput?.estimate?.() ?? null, readAheadBytes);
		return Math.max(1, Math.floor(bytes / manifest.chunkSize));
	}

	// moov в конце (mp4-layout.js): без него браузер не начнёт показ, а
	// последовательная подкачка дошла бы до него только через весь файл.
	function checkLayout(head) {
		if (layoutChecked || closed) return;
		layoutChecked = true;
		const loc = locateMoov(head, manifest.size);
		if (!loc || loc.moov !== "tail") return;
		const from = Math.floor(loc.tailStart / manifest.chunkSize);
		const to = Math.min(count - 1, Math.floor((Math.min(manifest.size, loc.tailStart + moovTailMaxBytes) - 1) / manifest.chunkSize));
		const indices = [];
		for (let i = Math.max(1, from); i <= to; i++) {
			if (!cache.get(`${namespace}:${i}`)) indices.push(i);
		}
		if (indices.length > 0) prefetchCipherChunks(manifest, indices, { serverUrl, fetchImpl, priority: PRIORITY.PLAYER });
	}

	// fromIdx — первый чанк ПОСЛЕ только что отданного окна. Дозаказ, только когда впереди
	// осталось меньше половины окна; перемотка (скачок назад или вперёд за окно) сбрасывает метку.
	function readAhead(fromIdx) {
		const aheadChunks = currentAheadChunks();
		if (closed || aheadChunks === 0 || fromIdx >= count) return;
		if (fromIdx > aheadUntil + 1 || fromIdx < aheadUntil - 2 * aheadChunks) aheadUntil = fromIdx - 1;
		if (aheadUntil >= fromIdx + Math.floor(aheadChunks / 2)) return;
		const stop = Math.min(count - 1, fromIdx + aheadChunks - 1);
		const indices = [];
		for (let i = Math.max(fromIdx, aheadUntil + 1); i <= stop; i++) {
			if (!cache.get(`${namespace}:${i}`)) indices.push(i);
		}
		aheadUntil = stop;
		if (indices.length > 0) prefetchCipherChunks(manifest, indices, { serverUrl, fetchImpl, priority: PRIORITY.AHEAD });
	}

	// Плеер закрыт (unregisterPlayerFile): новых упреждающих заказов нет; уже летящие
	// (не больше readAheadBytes) доедут в cipherRam и будут вытеснены по бюджету.
	function close() {
		closed = true;
	}

	async function loadChunk(index, trace) {
		const key = `${namespace}:${index}`;
		const cached = cache.get(key);
		if (cached) {
			if (index === 0) checkLayout(cached);
			return cached;
		}
		// MEDIA-PERF-TZ-5.md §2 — активное воспроизведение всегда PRIORITY.PLAYER,
		// в т.ч. fire-and-forget prefetch(index) ниже (вызывает loadChunk без
		// trace) — упреждающая подкачка следующего чанка ТОГО ЖЕ файла не менее
		// приоритетна, чем текущий, иначе она сама встанет за превью в очереди.
		const bytes = await getChunk(manifest, fileKey, index, { serverUrl, fetchImpl, trace, priority: PRIORITY.PLAYER });
		// Этап F, F3 (DESIGN.md) — чанк 0 закреплён: любое повторное открытие
		// файла (переоткрытие, переход к началу) попадает в кэш за Θ(1),
		// независимо от того, сколько чанков было загружено после.
		cache.put(key, bytes, { pin: index === 0 });
		if (index === 0) checkLayout(bytes);
		return bytes;
	}

	// Fire-and-forget: один чанк вперёд (DESIGN.md §3 — последовательное
	// воспроизведение монотонно возрастает, одного шага достаточно, чтобы
	// спрятать задержку следующего запроса без риска впустую качать данные
	// при перемотке). Ошибка — не часть контракта readRange, следующий
	// реальный запрос просто загрузит чанк синхронно, как без prefetch.
	function prefetch(index) {
		if (index >= count) return;
		loadChunk(index).catch(() => {});
	}

	// Склейка запросов (content.js COALESCE_BYTES): недостающие чанки окна
	// заказываются одним-несколькими Range до ~1 МБ, а не по запросу на
	// чанк. Уже лежащие в кэше плеера (расшифрованные) в заказ не попадают.
	function prefetchWindow(indices, trace) {
		const missing = indices.filter((i) => !cache.get(`${namespace}:${i}`));
		if (missing.length > 0) prefetchCipherChunks(manifest, missing, { serverUrl, fetchImpl, trace, priority: PRIORITY.PLAYER });
	}

	// MEDIA-PERF-TZ.md §3.2 — trace создаётся ЗДЕСЬ, на каждый вызов readRange
	// (= каждый Range-запрос браузера к <video>/<audio> через SW-мост), не
	// снаружи: у "открытия видео" нет одной чёткой границы начала/конца с
	// точки зрения потребителя (браузер сам решает, когда слать следующий
	// Range) — но у КАЖДОГО такого запроса есть, и именно это троит §5.1/§5.3.
	// onChunkArrived — MEDIA-PERF-TZ-4.md §5 (детектор простоя в SW-мосте):
	// вызывается на КАЖДЫЙ чанк, реально разрешившийся внутри mapPool (кэш-
	// попадание или сеть — оба "чанк в руках", застойный таймер моста должен
	// сброситься на любой прогресс). player-bridge.js пробрасывает это в
	// postMessage к SW (files-content:range-progress); сама функция про SW
	// ничего не знает — чистый хук.
	async function readRange(start, end, { onChunkArrived } = {}) {
		const { firstIdx, lastIdx, skipHead, skipTail } = rangeToChunks(start, end - start, {
			chunkSize: manifest.chunkSize,
			count,
			lastChunkSize,
		});

		const indices = [];
		for (let i = firstIdx; i <= lastIdx; i++) indices.push(i);

		const trace = startTrace("player-window", namespace, end - start);
		trace.count("chunksInWindow", indices.length);
		prefetchWindow(indices, trace);
		let inFlight = 0;
		let maxInFlight = 0;
		const parts = await mapPool(indices, WINDOW_CONCURRENCY, async (i) => {
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			try {
				const bytes = await loadChunk(i, trace);
				onChunkArrived?.();
				return bytes;
			} finally {
				inFlight--;
			}
		});
		trace.end({ maxInFlight });

		const joined = concatBytes(...parts);
		const tailCut = skipTail > 0 ? joined.length - skipTail : joined.length;
		const result = joined.subarray(skipHead, tailCut);

		prefetch(lastIdx + 1);
		readAhead(lastIdx + 1);
		return result;
	}

	// MEDIA-PERF-TZ-5.md §4 — потоковый вариант readRange: та же геометрия
	// (rangeToChunks/mapPool), но байты уходят в sink ПО МЕРЕ готовности, а не
	// одним финальным куском. sink: { chunk(seq, bytes), end(), error(err) }.
	// seq — позиция ЧАНКА В ЭТОМ ОКНЕ (0..indices.length-1), НЕ индекс чанка
	// манифеста — player-bridge.js/service-worker.js используют его только для
	// восстановления порядка на своей стороне, реальный номер чанка им не нужен.
	//
	// Буфер переупорядочивания ОБЯЗАТЕЛЕН: mapPool разрешает чанки вразнобой
	// (параллельная загрузка), sink обязан получать их строго по возрастанию
	// seq — переставленные местами байты дали бы битое видео молча, тот же
	// класс ошибки, что manifest.js предупреждает в шапке файла.
	async function streamRange(start, end, sink) {
		const { firstIdx, lastIdx, skipHead, skipTail } = rangeToChunks(start, end - start, {
			chunkSize: manifest.chunkSize,
			count,
			lastChunkSize,
		});

		const indices = [];
		for (let i = firstIdx; i <= lastIdx; i++) indices.push(i);
		const lastSeq = indices.length - 1;

		const trace = startTrace("player-window", namespace, end - start);
		trace.count("chunksInWindow", indices.length);
		prefetchWindow(indices, trace);

		const ready = new Map(); // seq -> Uint8Array (уже обрезанный skipHead/skipTail)
		let nextSeq = 0;
		let stopped = false; // взведён на error() — поздние успехи параллельных чанков не должны звать sink после него

		function flush() {
			if (stopped) return;
			while (ready.has(nextSeq)) {
				const bytes = ready.get(nextSeq);
				ready.delete(nextSeq);
				sink.chunk(nextSeq, bytes);
				nextSeq++;
			}
		}

		let inFlight = 0;
		let maxInFlight = 0;
		try {
			await mapPool(indices, WINDOW_CONCURRENCY, async (chunkIdx, seq) => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				try {
					const bytes = await loadChunk(chunkIdx, trace);
					// skipHead режет НАЧАЛО самого первого чанка окна (seq===0),
					// skipTail — КОНЕЦ самого последнего (seq===lastSeq). Единственный
					// чанк окна (lastSeq===0) получает ОБА среза последовательно —
					// то же самое, что старый joined.subarray(skipHead, len-skipTail)
					// на конкатенации целиком, применённое поштучно (порядок cut'ов
					// не важен, они трогают разные концы).
					let outBytes = bytes;
					if (seq === 0 && skipHead > 0) outBytes = outBytes.subarray(skipHead);
					if (seq === lastSeq && skipTail > 0) outBytes = outBytes.subarray(0, outBytes.length - skipTail);
					ready.set(seq, outBytes);
					flush();
				} finally {
					inFlight--;
				}
			});
		} catch (err) {
			stopped = true;
			trace.end({ maxInFlight, error: true });
			sink.error(err);
			return;
		}

		trace.end({ maxInFlight });
		prefetch(lastIdx + 1);
		readAhead(lastIdx + 1);
		sink.end();
	}

	return { readRange, streamRange, close };
}
