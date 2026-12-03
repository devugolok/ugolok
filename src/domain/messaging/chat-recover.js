// Мультиустройство, вариант B (FEATURE-SPECS/MULTIDEVICE.md): «Восстановить переписку».
// Пока этот браузер ждёт, что его подключит другое моё устройство, кнопку не показываем —
// сначала даём сработать варианту A (своё устройство — сразу, собеседник — через 10 минут).
export const CHAT_RECOVER_OFFER_AFTER_MS = 10 * 60_000;

export function shouldOfferChatRecover(oldestQueuedAtSec, nowMs) {
	if (typeof oldestQueuedAtSec !== "number" || !Number.isFinite(oldestQueuedAtSec)) return false;
	if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
	return nowMs - oldestQueuedAtSec * 1000 >= CHAT_RECOVER_OFFER_AFTER_MS;
}
