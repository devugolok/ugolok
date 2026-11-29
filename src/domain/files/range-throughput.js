// Оценка реальной скорости приёма с Blossom — по ФАКТУ пришедших байтов всех
// одновременных Range-GET (не по одному запросу: на HTTP/2 они делят один
// канал, скорость отдельного ответа занижает канал во столько раз, сколько их
// идёт параллельно).
//
// Зачем: замер 2026-10-21 05:32 МСК — получатель через VPN принимал ~60–230 КБ/с,
// а плеер качал склейками по 1 МБ и упреждением на 3 МБ. Каждая склейка шла
// 10–20 с, чанки отдавались плееру только целиком, первый кадр — через ~37 с.
// По этой оценке content.js уменьшает склейку (до 256 КБ), а player-session.js —
// упреждение, когда канал медленный.
export const THROUGHPUT_WINDOW_MS = 4000;
export const THROUGHPUT_MIN_SAMPLE_MS = 800;
export const SLOW_LINK_BYTES_PER_SEC = 512 * 1024;

export function createThroughputMeter({ windowMs = THROUGHPUT_WINDOW_MS, minSampleMs = THROUGHPUT_MIN_SAMPLE_MS, now = () => Date.now() } = {}) {
	let events = []; // [{ t, bytes }] за последние windowMs
	let lastEstimate = null;

	function prune(t) {
		const from = t - windowMs;
		while (events.length > 0 && events[0].t < from) events.shift();
	}

	return {
		note(bytes) {
			if (!(bytes > 0)) return;
			const t = now();
			events.push({ t, bytes });
			prune(t);
		},
		// Байт/с за окно или последняя оценка, пока замер короче minSampleMs.
		// Простои внутри окна оценку занижают — для решения «канал медленный»
		// это безопасная сторона.
		estimate() {
			const t = now();
			prune(t);
			if (events.length === 0) return lastEstimate;
			const span = t - events[0].t;
			if (span < minSampleMs) return lastEstimate;
			const total = events.reduce((sum, e) => sum + e.bytes, 0);
			lastEstimate = (total * 1000) / Math.min(windowMs, span);
			return lastEstimate;
		},
		reset() {
			events = [];
			lastEstimate = null;
		},
	};
}

// Один счётчик на приложение — так же, как одна очередь blossomQueue.
export const blossomThroughput = createThroughputMeter();

export const COALESCE_MIN_BYTES = 256 * 1024;
export const COALESCE_MAX_BYTES = 1024 * 1024;
// Склейка — столько, сколько канал принимает примерно за секунду, в пределах
// 256 КБ…1 МБ. Без замера — прежний 1 МБ (быстрый канал, задержка важнее байтов).
export function coalesceBytesFor(bytesPerSec) {
	if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return COALESCE_MAX_BYTES;
	return Math.min(COALESCE_MAX_BYTES, Math.max(COALESCE_MIN_BYTES, Math.round(bytesPerSec)));
}

export const READ_AHEAD_MIN_BYTES = 512 * 1024;
export const READ_AHEAD_SECONDS = 6;
// Упреждение — ~6 секунд канала, не больше заданного потолка (3 МБ), не меньше 512 КБ.
export function readAheadBytesFor(bytesPerSec, maxBytes) {
	if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return maxBytes;
	return Math.min(maxBytes, Math.max(READ_AHEAD_MIN_BYTES, Math.round(bytesPerSec * READ_AHEAD_SECONDS)));
}

// Сколько склеек качать одновременно: на медленном канале параллельные запросы
// только делят полосу и все приходят поздно — по одному.
export function runConcurrencyFor(bytesPerSec, fastConcurrency) {
	if (Number.isFinite(bytesPerSec) && bytesPerSec > 0 && bytesPerSec < SLOW_LINK_BYTES_PER_SEC) return 1;
	return fastConcurrency;
}
