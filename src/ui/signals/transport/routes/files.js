// Отдел «общие папки»: гранты доступа к папкам (#p:[я]) и операции внутри общих поддеревьев
// (#h:[rootId…]). Вынесено из transport.js без изменений (transport-decomposition.md, шаги 4–10);
// соединение, проверка подписей и слоты подписчиков — через ctx.
import { ctx } from "../ctx.js";
import { processedEventIds, isNewEvent } from "../event-gate.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { FILE_SHARE_GRANT_KIND, FILE_SUBTREE_OP_KIND } from "../../../../domain/files/share.js";
import { activeMountRootIds, handleIncomingShareGrant, handleIncomingSubtreeEvent } from "../../mounts.js";
import { t } from "../../i18n.js";
import { notifyShareReceived } from "../share-notify.js";
import { releaseEventCursor, unclaimEvent } from "../../event-claim.js";

// Этап 53 И6, задача 6.7 — FILE_SHARE_GRANT_KIND (тег #p:[я]), буквально
// тот же паттерн, что refreshChannelGrantSubscription выше (постоянная
// подписка, не ленивая активация — доля может прийти в любой момент,
// независимо от того, открыт ли экран "Файлы"). handleIncomingShareGrant
// (mounts.js) сама решает идемпотентность (owner+rootId уже смонтирован ->
// no-op) и переиспользует ЕДИНЫЙ Лампорт-счётчик дерева файлов (files.js's
// экспортированный label()) — без этого два независимых счётчика одного
// дерева (свои операции vs монтирование доли) разошлись бы.
export async function refreshFileShareGrantSubscription(ownerPubkey, privKey, dbKey) {
	if (!ctx.connection) return;
	if (!ctx.subs.fileShareGrant) {
		ctx.subs.fileShareGrant = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: async (events) => {
				let gotNewMount = false;
				for (const event of events) {
					if (!isNewEvent(event.id)) continue;
					const beforeCount = activeMountRootIds.value.length;
					// Имя по умолчанию — короткий hex владельца (человекочитаемое имя
					// из контактов — решение UI-слоя при отображении, не здесь;
					// пользователь всегда может переименовать узел-ссылку как любую
					// другую папку, ops.js's rename не меняется).
					try {
						const mounted = await handleIncomingShareGrant(ownerPubkey, privKey, dbKey, event, t("files.sharedFolderDefaultName", { pubkey: event.pubkey.slice(0, 8) }));
						releaseEventCursor(ctx.connection, "file-share-grants", event.id);
						// Уведомление — после того как доля уже смонтирована и курсор отпущен: его сбой не должен
						// заставить обработать грант заново.
						if (mounted) await notifyShareReceived(ownerPubkey, dbKey, event, mounted).catch(() => {});
					} catch {
						unclaimEvent(processedEventIds, ctx.connection, "file-share-grants", event);
						continue;
					}
					if (activeMountRootIds.value.length > beforeCount) gotNewMount = true;
				}
				if (gotNewMount) {
					// Новая доля — переподписка на #h ОБЯЗАНА подхватить её rootId
					// немедленно (тот же принцип, что refreshChannelContentSubscription
					// после нового channel-грантa).
					await refreshFileSubtreeOpSubscription(ownerPubkey, dbKey);
				}
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.fileShareGrant.handleMessage);
	}
	ctx.subs.fileShareGrant.subscribe("file-share-grants", [{ "#p": [ownerPubkey], kinds: [FILE_SHARE_GRANT_KIND] }]);
}

// Этап 53 И6, задача 6.7 — FILE_SUBTREE_OP_KIND (тег #h:[rootId,...] всех
// активных долей получателя), тот же паттерн, что refreshChannelContentSubscription
// (топики меняются со временем — новые доли — переподписка тем же subId
// идемпотентна).
export async function refreshFileSubtreeOpSubscription(ownerPubkey, dbKey) {
	if (!ctx.connection) return;
	const rootIds = activeMountRootIds.value;
	if (rootIds.length === 0) return;

	if (!ctx.subs.fileSubtreeOp) {
		ctx.subs.fileSubtreeOp = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: async (events) => {
				for (const event of events) {
					if (!isNewEvent(event.id)) continue;
					try {
						await handleIncomingSubtreeEvent(ownerPubkey, dbKey, event);
						releaseEventCursor(ctx.connection, "file-subtree-ops", event.id);
					} catch {
						unclaimEvent(processedEventIds, ctx.connection, "file-subtree-ops", event);
					}
				}
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.fileSubtreeOp.handleMessage);
	}
	ctx.subs.fileSubtreeOp.subscribe("file-subtree-ops", [{ "#h": rootIds, kinds: [FILE_SUBTREE_OP_KIND] }]);
}
