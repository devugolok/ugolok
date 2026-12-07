// Окно видимых пузырей. Высоты разные, поэтому не ряд фиксированной
// высоты из списка файлов: неизвестное оцениваем, уже показанное запоминаем.
// В DOM остаётся кадр и запас сверху и снизу, остальное — пустые проставки.

export const SLICE_OVERSCAN = 8;
export const SLICE_MIN = 24;
// Короткая переписка рисуется целиком: срез на ней только мигает скроллбаром.
export const SLICE_FULL_UNDER = 48;
const GAP_FALLBACK = 8;

export function messageEstimate(message, known) {
	const hit = known?.get(message?.msgId);
	if (hit > 0) return hit;
	let height = 48;
	const text = typeof message?.text === "string" ? message.text : "";
	if (text.length > 0) height += Math.min(280, Math.ceil(text.length / 48) * 22);
	const attachments = Array.isArray(message?.attachments) ? message.attachments.length : message?.attachment ? 1 : 0;
	if (attachments > 0) height += 160;
	if (message?.box > 0) height += message.box;
	return height;
}

// prefix[i] — верх сообщения i. prefix[n] — низ последнего, без лишнего зазора.
export function buildPrefix(messages, known, gap = GAP_FALLBACK) {
	const n = messages.length;
	const prefix = new Array(n + 1);
	prefix[0] = 0;
	for (let i = 0; i < n; i++) {
		prefix[i + 1] = prefix[i] + messageEstimate(messages[i], known);
		if (i + 1 < n) prefix[i + 1] += gap;
	}
	return prefix;
}

// Якорь — id первого отрисованного. Подгрузка сверху сдвигает индекс,
// а не заменяет пузыри в кадре.
export function deriveRange(messages, anchorId, size) {
	const n = messages.length;
	if (n === 0) return { start: 0, end: 0 };
	if (n <= SLICE_FULL_UNDER) return { start: 0, end: n };
	const count = Math.max(1, Math.min(size || SLICE_MIN, n));
	if (!anchorId) return { start: Math.max(0, n - count), end: n };
	let idx = -1;
	for (let i = 0; i < n; i++) {
		if (messages[i].msgId === anchorId) {
			idx = i;
			break;
		}
	}
	if (idx < 0) return { start: Math.max(0, n - count), end: n };
	return { start: idx, end: Math.min(n, idx + count) };
}

// Запас в пикселях, не в оценках высоты: оценка и живой кадр расходятся,
// и окно начинает прыгать туда-сюда на каждом событии прокрутки.
export function sliceCoversViewport({ firstTop, lastBottom, hostTop, hostBottom, atStart, atEnd, slackPx }) {
	const slack = slackPx > 0 ? slackPx : 0;
	const above = !!atStart || firstTop <= hostTop - slack;
	const below = !!atEnd || lastBottom >= hostBottom + slack;
	return above && below;
}

export function sliceRange(prefix, viewStart, viewEnd, overscan = SLICE_OVERSCAN) {
	const n = prefix.length - 1;
	if (n <= 0) return { start: 0, end: 0 };
	if (n <= SLICE_FULL_UNDER) return { start: 0, end: n };
	const total = prefix[n];
	const view = Math.max(0, viewEnd - viewStart);
	if (total <= view + 1) return { start: 0, end: n };
	const startPx = Math.max(0, viewStart);
	const endPx = Math.max(startPx, viewEnd);
	let lo = 0;
	let hi = n;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (prefix[mid + 1] <= startPx) lo = mid + 1;
		else hi = mid;
	}
	let start = lo;
	let end = start;
	while (end < n && prefix[end] < endPx) end += 1;
	start = Math.max(0, start - overscan);
	end = Math.min(n, end + overscan);
	if (end - start < SLICE_MIN) {
		end = Math.min(n, start + SLICE_MIN);
		start = Math.max(0, end - SLICE_MIN);
	}
	return { start, end };
}
