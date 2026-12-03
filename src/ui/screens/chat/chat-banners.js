// Плашки над лентой, выводимые из данных переписки. Вынесено из chat-window.jsx (2026-10-22).
import { selectAwaitingCommitter } from "../../../domain/messaging/awaiting-committer.js";

// awaitingCommitter — свои сообщения ждут в очереди, пока переписка не установлена
// (MESSAGE-DELIVERY-TZ.md, З1.4); oldestQueuedAt — время самого старого из них.
// pendingStrangerAcceptance — собеседник не в контактах и ни разу здесь не писал:
// «галочка» relay ещё не значит, что он получил (З5.6).
export function chatBanners({ messages, ownerPubkey, pendingMsgIds, contacts, contactPubkey }) {
	const ownQueued = selectAwaitingCommitter(messages, ownerPubkey, pendingMsgIds);
	const awaitingCommitter = ownQueued.length > 0;
	const oldestQueuedAt = awaitingCommitter ? Math.min(...ownQueued.map((m) => m.sentAt)) : null;
	const partnerHasWrittenHere = messages.some((m) => m.senderPubkey === contactPubkey);
	const pendingStrangerAcceptance = !contacts.includes(contactPubkey) && !partnerHasWrittenHere;
	// Мультиустройство (FEATURE-SPECS/MULTIDEVICE.md): очередь есть, а в ленте уже есть
	// настоящая переписка — значит, ждём не собеседника, а подключения ЭТОГО браузера
	// другим моим устройством (тот же признак, что гейт И4 в chat.js: hasAnyMessagesFor).
	// Приглашение собеседнику здесь бесполезно — кнопки «ещё раз» нет.
	const awaitingOwnDevice = awaitingCommitter && messages.some((m) => m.status !== "queued" && m.status !== "failed");
	return { awaitingCommitter, awaitingOwnDevice, oldestQueuedAt, pendingStrangerAcceptance };
}
