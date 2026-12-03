// Отдел «зеркало»: история собственных сообщений с других моих устройств (разовый догоняющий
// запрос и живая подписка). Вынесено из transport.js без изменений (transport-decomposition.md,
// шаги 4–10); соединение, проверка подписей и слот подписчика — через ctx.
import { ctx } from "../ctx.js";
import { receiveLamportTick } from "../lamport.js";
import { processedEventIds, isNewEvent } from "../event-gate.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { upsertMessage } from "../../../../domain/messaging/chat.js";
import { decryptMirrorPayload, buildMirroredMessageRow, KIND_MESSAGE_MIRROR } from "../../../../domain/messaging/mirror.js";
import { bumpMessagingActivity } from "../../chats.js";
import { getChatTombstone, mirrorReopensDeletedChat } from "../../../../domain/messaging/chat-tombstone.js";
import { releaseEventCursor, unclaimEvent } from "../../event-claim.js";
import { backfillHistory, historyStreamKey } from "../../../../core/sync/history-backfill.js";
import { HISTORY_PAGE_SIZE } from "../../../../core/sync/history-page.js";

// Одно событие зеркала. Часы тикают только когда строка реально появилась:
// повтор того же id (и после сброса processedEventIds) upsert не вставляет
// и receive() не зовётся. Сбой расшифровки снимает метку, чтобы попытка повторилась.
export async function ingestMirroredEvent(ownerPubkey, mirrorKey, dbKey, event, { subId } = {}) {
	if (!event?.id || !isNewEvent(event.id)) return false;
	try {
		const payload = decryptMirrorPayload(event.content, mirrorKey);
		const mirroredRow = buildMirroredMessageRow(ownerPubkey, payload, event.id);
		// Зеркало собственных сообщений тоже не возвращает удалённую переписку.
		// Повторная публикация ставит новый created_at старому sentAt — смотрим оба.
		const tomb = await getChatTombstone(ownerPubkey, mirroredRow.chatId);
		if (!mirrorReopensDeletedChat(tomb, event.created_at, payload.sentAt)) return false;
		const inserted = await upsertMessage(mirroredRow, dbKey, "mirror");
		if (inserted === true) await receiveLamportTick(ownerPubkey, payload.lamportTs);
		if (subId) releaseEventCursor(ctx.connection, subId, event.id);
		return inserted === true;
	} catch (e) {
		console.warn("ingestMirroredEvent: не удалось разобрать зеркалированное сообщение", e);
		if (subId) unclaimEvent(processedEventIds, ctx.connection, subId, event);
		else processedEventIds.delete(event.id);
		return false;
	}
}

// DESIGN.md, этап 25, раздел 2 — история kind 446. NAY-87: реле молча режет выдачу,
// поэтому идём страницами until. Первая страница обязана ответить (как прежний
// разовый catch-up). Обрыв дальше сохраняет курсор, вход продолжается.
export async function syncMirroredHistory(ownerPubkey, mirrorKey, dbKey) {
	if (!ctx.connection) {
		throw new Error("нет активного соединения — вызовите ensureConnected() перед syncMirroredHistory()");
	}
	await backfillHistory({
		connection: ctx.connection,
		ownerPubkey,
		stream: historyStreamKey("mirror", [ownerPubkey]),
		filter: { authors: [ownerPubkey], kinds: [KIND_MESSAGE_MIRROR] },
		verifyBatch: ctx.verifyBatch,
		throwOnFirstError: true,
		onPage: async (events) => {
			for (const event of events) await ingestMirroredEvent(ownerPubkey, mirrorKey, dbKey, event);
		},
	});
}

// Этап 72 — постоянная подписка сразу после catch-up. Живой фильтр — последняя
// страница и новые события; более старое дочитывает syncMirroredHistory.
export async function refreshLiveMirrorSubscription(ownerPubkey, mirrorKey, dbKey) {
	if (!ctx.connection) return;

	if (!ctx.subs.mirror) {
		ctx.subs.mirror = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: async (events) => {
				// Открытый экран чата перечитывает окно только по этому сигналу.
				let activityChanged = false;
				for (const event of events) {
					if (await ingestMirroredEvent(ownerPubkey, mirrorKey, dbKey, event, { subId: "live-mirror" })) activityChanged = true;
				}
				if (activityChanged) bumpMessagingActivity();
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.mirror.handleMessage);
	}
	ctx.subs.mirror.subscribe("live-mirror", [{ authors: [ownerPubkey], kinds: [KIND_MESSAGE_MIRROR], limit: HISTORY_PAGE_SIZE }]);
}
