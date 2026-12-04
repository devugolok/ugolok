// Всё, что в окне чата зависит от времени, — здесь, в маленьких компонентах со своей подпиской на
// общие часы (signals/clock.js). Раньше часы читало само окно чата, и каждые 30 с перерисовывалось
// всё окно вместе с лентой сообщений, даже когда на экране не было ничего, что зависит от времени.
// Теперь тик перерисовывает только эти подписи, а когда их нет на экране — часы вовсе не идут.
import { useEffect } from "preact/hooks";
import { t, currentLocale } from "../../signals/i18n.js";
import { useClock, wakeClockAt } from "../../signals/clock.js";
import { formatLastSeen } from "../../format-last-seen.js";
import { clampLastSeenAt } from "../../../domain/messaging/peer-presence.js";
import { isPresenceFresh } from "../../../domain/messaging/session-presence.js";
import { shouldOfferChatOpenResend, CHAT_OPEN_RESEND_AFTER_MS } from "../../../domain/messaging/chat-open-resend.js";
import { shouldOfferChatRecover, CHAT_RECOVER_OFFER_AFTER_MS } from "../../../domain/messaging/chat-recover.js";

// «был в сети …» под именем собеседника. Окно показывает её, только если время известно
// (clampLastSeenAt(lastSeenAt) != null) — тогда подпись непустая.
export function LastSeenLabel({ lastSeenAt }) {
	const nowTick = useClock();
	const nowSec = Math.floor(nowTick / 1000);
	const clamped = clampLastSeenAt(lastSeenAt, nowSec);
	if (clamped != null && isPresenceFresh(clamped, nowSec)) return t("contacts.card.online");
	return formatLastSeen(clamped == null ? null : clamped * 1000, nowTick, { locale: currentLocale.value });
}

function formatQueuedDuration(sinceSeconds, nowMs) {
	const totalSeconds = Math.max(0, Math.floor(nowMs / 1000) - sinceSeconds);
	const minutes = Math.floor(totalSeconds / 60);
	if (minutes < 1) return t("chat.window.awaitingCommitterDurationSeconds");
	if (minutes < 60) return t("chat.window.awaitingCommitterDurationMinutes", { minutes });
	return t("chat.window.awaitingCommitterDurationHours", { hours: Math.floor(minutes / 60) });
}

// Этап 4 (MESSAGE-DELIVERY-TZ.md, вариант C) — «ждёт N мин» и кнопка «повторить» ровно к сроку
// (wakeClockAt). Окно монтирует строку только пока есть сообщения в очереди.
export function AwaitingCommitterRow({ oldestQueuedAt, resendState, onResend }) {
	const nowTick = useClock();
	useEffect(() => {
		if (!Number.isFinite(oldestQueuedAt)) return;
		return wakeClockAt(oldestQueuedAt * 1000 + CHAT_OPEN_RESEND_AFTER_MS);
	}, [oldestQueuedAt]);
	return (
		<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
			<p class="panel__hint t-hint" role="status">
				{t("chat.window.awaitingCommitter")} {formatQueuedDuration(oldestQueuedAt, nowTick)}
			</p>
			{shouldOfferChatOpenResend(oldestQueuedAt, nowTick) && (
				<button type="button" class="btn btn--secondary rigid" onClick={onResend} disabled={resendState === "sending"}>
					{resendState === "sent" ? t("chat.window.awaitingCommitterResendDone") : resendState === "failed" ? t("chat.window.awaitingCommitterResendFailed") : t("chat.window.awaitingCommitterResend")}
				</button>
			)}
		</div>
	);
}

// Мультиустройство (FEATURE-SPECS/MULTIDEVICE.md): этот браузер ещё не в группе, а
// переписка уже была — подключит другое моё устройство (вариант A). Через 10 минут —
// кнопка «Восстановить переписку» (вариант B: пересоздать группу, собеседник примет сам).
export function AwaitingOwnDeviceRow({ oldestQueuedAt, recoverState, onRecover }) {
	const nowTick = useClock();
	useEffect(() => {
		if (!Number.isFinite(oldestQueuedAt)) return;
		return wakeClockAt(oldestQueuedAt * 1000 + CHAT_RECOVER_OFFER_AFTER_MS);
	}, [oldestQueuedAt]);
	return (
		<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
			<p class="panel__hint t-hint" role="status">
				{t("chat.window.awaitingOwnDevice")} {formatQueuedDuration(oldestQueuedAt, nowTick)}
			</p>
			{shouldOfferChatRecover(oldestQueuedAt, nowTick) && (
				<button type="button" class="btn btn--secondary rigid" onClick={onRecover} disabled={recoverState === "busy"}>
					{recoverState === "busy" ? t("chat.window.recoverChatBusy") : recoverState === "failed" ? t("chat.window.recoverChatFailed") : t("chat.window.recoverChat")}
				</button>
			)}
		</div>
	);
}
