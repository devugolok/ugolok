// Кнопка «отправить приглашение ещё раз» — повтор kind 3012. Сразу после
// первого сообщения она бесполезна: первый пинг только что ушёл. Минута —
// тот же порог, что текст «меньше минуты» у плашки ожидания.
export const CHAT_OPEN_RESEND_AFTER_MS = 60_000;

export function shouldOfferChatOpenResend(oldestQueuedAtSec, nowMs) {
	if (typeof oldestQueuedAtSec !== "number" || !Number.isFinite(oldestQueuedAtSec)) return false;
	if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
	return nowMs - oldestQueuedAtSec * 1000 >= CHAT_OPEN_RESEND_AFTER_MS;
}
