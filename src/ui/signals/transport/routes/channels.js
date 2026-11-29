// Отдел «каналы»: гранты доступа (#p:[я]), контент каналов (#h-топики), буфер «рано» и его
// повторы, разовая подгрузка названий новых каналов. Вынесено из transport.js без изменений
// (transport-decomposition.md, шаги 4–10); соединение, проверка подписей и слоты — через ctx.
import { ctx } from "../ctx.js";
import { usernameFor, truncateForNotification } from "../notify-text.js";
import { processedEventIds, isNewEvent, pendingUndecryptedByChannel, CHANNEL_CONTENT_RETRY_TTL_MS, channelTopicOf, bufferUndecryptedChannelEvent, serializedPerChannelTopic } from "../event-gate.js";
import { fetchProfiles } from "../queries.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { db } from "../../../../core/store/database.js";
import { bumpMessagingActivity } from "../../chats.js";
import { ensureProfilesFetched } from "../../contacts.js";
import { navigateFromNotification } from "../../notification-nav.js";
import { receiveChannelKeyGrant, receiveChannelMetadata, receiveAllowlistUpdate, receiveChannelDeletion } from "../../../../domain/content/channel.js";
import { receivePost, receivePostDeletion } from "../../../../domain/content/post.js";
import { receiveComment } from "../../../../domain/content/comments.js";
import { CHANNEL_REACTION_KIND, receiveReaction } from "../../../../domain/content/reactions.js";
import { receiveChannelMessage } from "../../../../domain/content/channel-chat.js";
import { ChannelContentNotReadyError } from "../../../../domain/content/channel-content-errors.js";
import { CHANNEL_BAN_KIND, receiveBanAnnouncement } from "../../../../domain/content/moderation.js";
import { loadUiSettings } from "../../../../domain/settings/ui-settings.js";
import { isChannelContentRead } from "../../../../domain/content/channel-read-status.js";
import { notifyAndLog } from "../../../../domain/notifications/journal.js";
import { toPreviewText } from "../../../../core/markdown/preview.js";
import { t } from "../../i18n.js";
import { fromEncryptedRow } from "../../../../core/store/encrypted-table.js";
import { releaseEventCursor, unclaimEvent } from "../../event-claim.js";
import { backfillHistory, historyStreamKey } from "../../../../core/sync/history-backfill.js";
import { HISTORY_PAGE_SIZE } from "../../../../core/sync/history-page.js";

const CHANNEL_HISTORY_KINDS = [30060, 30054, 30061, 30062, 30063, CHANNEL_REACTION_KIND, CHANNEL_BAN_KIND, 5];
const channelHistoryInflight = new Map();

function scheduleChannelHistoryBackfill(ownerPubkey, dbKey, topics) {
	if (!ctx.connection || topics.length === 0) return;
	const stream = historyStreamKey("channels", topics);
	if (channelHistoryInflight.has(stream)) return;
	const job = backfillHistory({
		connection: ctx.connection,
		ownerPubkey,
		stream,
		filter: { "#h": topics, kinds: CHANNEL_HISTORY_KINDS },
		verifyBatch: ctx.verifyBatch,
		throwOnFirstError: false,
		onPage: (events) => handleChannelContentBatch(ownerPubkey, dbKey, "channel-content", events),
	})
		.catch((e) => {
			console.warn("refreshChannelContentSubscription: постраничная история не дочитана, продолжим в следующий раз", e);
		})
		.finally(() => {
			channelHistoryInflight.delete(stream);
		});
	channelHistoryInflight.set(stream, job);
}

// Этап 30 — kind 30053 (VIEW-грант), тег #p: [я]. Постоянная подписка (тот же принцип,
// что refreshLiveProfileSubscription) — грант может прийти в любой момент (владелец
// добавил тебя в видимую группу уже ПОСЛЕ того, как ты открыл приложение).
export async function refreshChannelGrantSubscription(ownerPubkey, privKey, dbKey) {
	if (!ctx.connection) return;
	if (!ctx.subs.channelGrant) {
		ctx.subs.channelGrant = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: async (events) => {
				// НАЙДЕНО ЖИВЫМ ЗАМЕРОМ (этап 34, AC-12) — тот же класс находки, что
				// giftWrapSubscriber выше: refreshChannelContentSubscription (Dexie-запрос
				// + REQ-переподписка на relay) и bumpMessagingActivity на КАЖДЫЙ грант — при
				// батче из N грантов это N лишних REQ-циклов вместо одного. Один раз после
				// всего батча достаточно (topics всё равно читаются заново целиком).
				let gotNewGrant = false;
				const grantedChannelTopics = []; // Этап 74 — см. retry ниже
				for (const event of events) {
					// КРИТИЧНО именно здесь (этап 47-довесок-4): без этой проверки redelivery
					// СТАРОГО гранта на resubscribe снова ставил бы gotNewGrant=true и запускал
					// бы refreshChannelContentSubscription — мультипликативный каскад с ним же.
					if (!isNewEvent(event.id)) continue;
					try {
						const granted = await receiveChannelKeyGrant(ownerPubkey, privKey, dbKey, event.pubkey, event);
						releaseEventCursor(ctx.connection, "channel-grants", event.id);
						// null — грант закрыт уже применённым отзывом. Это не сбой: повторять не надо.
						if (!granted?.channelTopic) continue;
						gotNewGrant = true;
						grantedChannelTopics.push(granted.channelTopic);
					} catch {
						// не мой грант / повреждён — пропустить, не ронять батч
						unclaimEvent(processedEventIds, ctx.connection, "channel-grants", event);
					}
				}
				if (gotNewGrant) {
					// Живой тест 2026-10-21: строку канала показываем сразу, метаданные
					// нового топика — разовым узким REQ до общей переподписки.
					bumpMessagingActivity();
					primeNewChannelTopics(ownerPubkey, dbKey, grantedChannelTopics);
					// Новый канал стал известен (получен channelTopic) — переподписка на
					// контент (kind 30060/30054) обязана подхватить его topic немедленно,
					// иначе метаданные/allowlist этого канала не придут до следующего
					// перезахода (тот же класс находки, что этап 27-довесок-7 для профилей).
					await refreshChannelContentSubscription(ownerPubkey, dbKey);
					// Этап 74 — М3 для контента каналов: свежий грант (новая/первая версия
					// ключа) — второй момент (наравне с "успешно применённое событие контента"
					// в refreshChannelContentSubscription выше), когда ранее отложенный
					// контент этого канала может, наконец, примениться.
					const settings = await loadUiSettings(ownerPubkey, dbKey);
					for (const channelTopic of grantedChannelTopics) {
						await retryBufferedChannelContentEvents(channelTopic, ownerPubkey, dbKey, settings);
					}
					bumpMessagingActivity(); // channels.jsx узнаёт о новом "Доступном" канале
				}
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.channelGrant.handleMessage);
	}
	ctx.subs.channelGrant.subscribe("channel-grants", [{ "#p": [ownerPubkey], kinds: [30053] }]);
}

// Этап 74 — вынесено из onBatch (было инлайн), БЕЗ ИЗМЕНЕНИЯ логики диспетчеризации:
// переиспользуется И основным циклом ниже, И retryBufferedChannelContentEvents, тот
// же приём, что processOneGroupMessageEvent (М3) выше по файлу. Бросает НАРУЖУ —
// ChannelContentNotReadyError (буферизуемо, см. onBatch) либо любую другую ошибку
// (не буферизуется, тихий discard на стороне вызывающего, как было раньше).
export async function processOneChannelContentEvent(ownerPubkey, dbKey, settings, event) {
	// Разрешаем channelId по h-тегу ОДИН раз — нужен как entityId для
	// notify() (этап 47, per-channel override) во всех ветках ниже, кроме
	// 30060/30054 (у них своя, более ранняя точка входа без уведомлений).
	// Расшифровываем ЗДЕСЬ, ДО любых мутаций этой итерации (этап 47-довесок-3,
	// найденное — receiveBanAnnouncement ниже может УДАЛИТЬ эту же строку
	// channels, если банят самого owner'а/зрителя; название нужно взять из
	// состояния "до", а не гонять новый запрос "после" и получить пустоту).
	const hTag = event.tags.find((t) => t[0] === "h");
	const channelRowForNotifyRaw = hTag
		? await db.table("channels").where("channelTopic").equals(hTag[1]).and((r) => r.ownerPubkey === ownerPubkey).first()
		: null;
	const channelRowForNotify = channelRowForNotifyRaw ? fromEncryptedRow(channelRowForNotifyRaw, dbKey) : null;
	const channelId = channelRowForNotify?.id;
	const channelName = channelRowForNotify?.name || "канал без названия";

	if (event.kind === 30060) {
		await receiveChannelMetadata(ownerPubkey, dbKey, event);
	} else if (event.kind === 30054) {
		await receiveAllowlistUpdate(ownerPubkey, dbKey, ownerPubkey, event);
	} else if (event.kind === 30061) {
		// Этап 31 — receivePost сама проверяет авторство (event.pubkey ===
		// creatorPubkey, DESIGN.md формализация 2) — здесь только диспетчеризация.
		const applied = await receivePost(ownerPubkey, dbKey, event);
		// Не своё же эхо (я — владелец, вижу свой опубликованный пост через ту же
		// подписку по topic) — уведомление только на ЧУЖОЙ, т.е. буквально всегда
		// (пост может быть только от владельца, а не-владелец не пишет посты), но
		// проверка event.pubkey оставлена явной — дешевле, чем гадать по роли.
		// Этап 50 (N1) — redelivery на релогине/reconnect иначе повторно
		// уведомлял бы о контенте, уже прочитанном (в этой сессии или на
		// другом устройстве) — курсор channelSyncState уже синхронизирован
		// на этот момент (rebuildChannelReadStatus в начале connect()).
		if (
			applied &&
			event.pubkey !== ownerPubkey &&
			// Этап 74 — найдено живой проверкой: "available" (есть VIEW, браузит канал,
			// НЕ подписан) получал уведомления о новом контенте наравне с "subscriber" —
			// уведомления обязаны идти только тем, кто явно подписался ("Подписки"), не
			// каждому, у кого просто есть доступ ("Доступные"). role !== "available"
			// покрывает и "subscriber", и "owner" (сиблинг-устройство владельца).
			channelRowForNotify?.role !== "available" &&
			!(await isChannelContentRead(ownerPubkey, channelId, event.created_at))
		) {
			// postId — тот же приём, что post.js's receivePost (d-tag формата
			// "{channelId}:{postId}", plaintext) — нужен и для чтения только что
			// сохранённого текста (для тела уведомления), и для click-нав.
			const dTag = event.tags.find((t) => t[0] === "d")?.[1];
			const postId = dTag?.slice(dTag.indexOf(":") + 1);
			const postRow = postId ? fromEncryptedRow(await db.table("posts").get([ownerPubkey, postId]), dbKey) : null;
			const navTarget = { screen: "channels", channelId, postId, subTab: "posts" };
			const postTitleKey = "journal.newPostTitle";
			const postTitleParams = { channel: channelName };
			await notifyAndLog(
				ownerPubkey,
				dbKey,
				settings,
				"channels",
				"posts",
				{
					title: t(postTitleKey, postTitleParams),
					// Пост — rich-профиль (как post-card.jsx), не общий lite-хелпер.
					body: toPreviewText(postRow?.text, { profile: "rich" }),
					titleKey: postTitleKey,
					titleParams: postTitleParams,
					navTarget,
					onClick: () => navigateFromNotification(navTarget),
					occurredAt: event.created_at * 1000,
				},
				channelId,
			);
		}
	} else if (event.kind === 30062) {
		// Этап 47 — раньше комментарии были вне скоупа уведомлений вовсе
		// (найденный пробел, CONTRACTS.md). receiveComment сама проверяет
		// COMMENT-allowlist — здесь диспетчеризация + обнаружение "ответили мне".
		const applied = await receiveComment(ownerPubkey, dbKey, event);
		// Этап 50 (N1) — см. пояснение у kind 30061 выше.
		if (
			applied &&
			event.pubkey !== ownerPubkey &&
			// Этап 74 — найдено живой проверкой: "available" (есть VIEW, браузит канал,
			// НЕ подписан) получал уведомления о новом контенте наравне с "subscriber" —
			// уведомления обязаны идти только тем, кто явно подписался ("Подписки"), не
			// каждому, у кого просто есть доступ ("Доступные"). role !== "available"
			// покрывает и "subscriber", и "owner" (сиблинг-устройство владельца).
			channelRowForNotify?.role !== "available" &&
			!(await isChannelContentRead(ownerPubkey, channelId, event.created_at))
		) {
			// commentId парсится из d-тега тем же приёмом, что comments.js's
			// receiveComment (d-tag формата "{postId}:{commentId}", plaintext, без
			// расшифровки) — нужен и для тела уведомления, и для click-нав, и для
			// поиска родителя ниже.
			const dTag = event.tags.find((t) => t[0] === "d")?.[1];
			const commentId = dTag?.slice(dTag.indexOf(":") + 1);
			const storedComment = commentId ? fromEncryptedRow(await db.table("comments").get([ownerPubkey, commentId]), dbKey) : null;
			const commentNavTarget = { screen: "channels", channelId, postId: storedComment?.postId, commentId, subTab: "posts" };
			const commentTitleKey = "journal.newCommentTitle";
			const commentTitleParams = { channel: channelName };
			await notifyAndLog(
				ownerPubkey,
				dbKey,
				settings,
				"channels",
				"comments",
				{
					title: t(commentTitleKey, commentTitleParams),
					body: truncateForNotification(storedComment?.text),
					titleKey: commentTitleKey,
					titleParams: commentTitleParams,
					navTarget: commentNavTarget,
					onClick: () => navigateFromNotification(commentNavTarget),
					occurredAt: event.created_at * 1000,
				},
				channelId,
			);
			// "Ответили МНЕ" — отдельная, обычно более громкая категория (DESIGN.md):
			// родитель (parentId) — либо мой пост, либо мой же комментарий.
			const parentId = storedComment?.parentId;
			if (parentId) {
				const parentPost = await db.table("posts").get([ownerPubkey, parentId]);
				const parentComment = !parentPost ? await db.table("comments").get([ownerPubkey, parentId]) : null;
				const parentAuthor = parentPost
					? fromEncryptedRow(parentPost, dbKey)?.authorPubkey
					: parentComment
						? fromEncryptedRow(parentComment, dbKey)?.authorPubkey
						: null;
				if (parentAuthor === ownerPubkey) {
					await ensureProfilesFetched([event.pubkey], fetchProfiles).catch(() => {});
					const replyTitleKey = "journal.replyTitle";
					const replyTitleParams = { channel: channelName, username: usernameFor(event.pubkey) };
					const replyBodyKey = "journal.quotedText";
					const replyBodyParams = { text: truncateForNotification(storedComment?.text) };
					await notifyAndLog(ownerPubkey, dbKey, settings, "replies", null, {
						title: t(replyTitleKey, replyTitleParams),
						body: t(replyBodyKey, replyBodyParams),
						titleKey: replyTitleKey,
						titleParams: replyTitleParams,
						bodyKey: replyBodyKey,
						bodyParams: replyBodyParams,
						navTarget: commentNavTarget,
						onClick: () => navigateFromNotification(commentNavTarget),
						occurredAt: event.created_at * 1000,
					});
				}
			}
		}
	} else if (event.kind === CHANNEL_REACTION_KIND) {
		// ТЗ редизайн канала A — kind 30067. Не двигаем read-cursor канала,
		// не создаём inbox-уведомление. bumpMessagingActivity — у батча ниже,
		// чтобы открытая страница записи перечитала агрегаты.
		await receiveReaction(ownerPubkey, dbKey, event);
	} else if (event.kind === 30063) {
		// Этап 32 — receiveChannelMessage сама проверяет COMMENT-allowlist
		// (тот же принцип, что receiveComment) — здесь только диспетчеризация.
		const applied = await receiveChannelMessage(ownerPubkey, dbKey, event);
		// Этап 50 (N1) — см. пояснение у kind 30061 выше.
		if (
			applied &&
			event.pubkey !== ownerPubkey &&
			// Этап 74 — найдено живой проверкой: "available" (есть VIEW, браузит канал,
			// НЕ подписан) получал уведомления о новом контенте наравне с "subscriber" —
			// уведомления обязаны идти только тем, кто явно подписался ("Подписки"), не
			// каждому, у кого просто есть доступ ("Доступные"). role !== "available"
			// покрывает и "subscriber", и "owner" (сиблинг-устройство владельца).
			channelRowForNotify?.role !== "available" &&
			!(await isChannelContentRead(ownerPubkey, channelId, event.created_at))
		) {
			const dTag = event.tags.find((t) => t[0] === "d")?.[1];
			const messageId = dTag?.slice(dTag.indexOf(":") + 1);
			const messageRow = messageId
				? fromEncryptedRow(await db.table("channelMessages").get([ownerPubkey, messageId]), dbKey)
				: null;
			await ensureProfilesFetched([event.pubkey], fetchProfiles).catch(() => {});
			const chatNavTarget = { screen: "channels", channelId, subTab: "chat" };
			const chatMsgTitleKey = "journal.chatMessageTitle";
			const chatMsgTitleParams = { channel: channelName };
			const chatMsgBodyKey = "journal.userPrefixedText";
			const chatMsgBodyParams = { username: usernameFor(event.pubkey), text: truncateForNotification(messageRow?.text) };
			await notifyAndLog(
				ownerPubkey,
				dbKey,
				settings,
				"channels",
				"chat",
				{
					title: t(chatMsgTitleKey, chatMsgTitleParams),
					body: t(chatMsgBodyKey, chatMsgBodyParams),
					titleKey: chatMsgTitleKey,
					titleParams: chatMsgTitleParams,
					bodyKey: chatMsgBodyKey,
					bodyParams: chatMsgBodyParams,
					navTarget: chatNavTarget,
					onClick: () => navigateFromNotification(chatNavTarget),
					occurredAt: event.created_at * 1000,
				},
				channelId,
			);
		}
	} else if (event.kind === 5) {
		// Этап 50-довесок-2 — владелец удалил канал целиком (kind-5 адресуемое
		// удаление kind 30060). receiveChannelDeletion сама проверяет авторство
		// (двойная сверка — тег И channelRow.creatorPubkey, см. channel.js) и
		// каскадно чистит локальные данные (deleteChannelLocally). Читает имя
		// ДО удаления — нужно для текста уведомления, после звать поздно.
		const deletionResult = await receiveChannelDeletion(ownerPubkey, dbKey, event);
		if (deletionResult.applied) {
			// category "moderation" (не "channels" — там нет подходящей
			// подкатегории под "канал исчез целиком", а notifications.channels.*
			// без записи в settings всегда 'off', см. resolveNotificationLevel) —
			// тот же bucket, что бан ("моё отношение к каналу необратимо
			// изменилось, узнать обязан всегда"), поэтому ВСЕГДА 'sound'.
			const deletedNavTarget = { screen: "channels" };
			const deletedTitleKey = "journal.channelDeletedTitle";
			const deletedTitleParams = { channel: deletionResult.channelName };
			await notifyAndLog(ownerPubkey, dbKey, settings, "moderation", "ban", {
				title: t(deletedTitleKey, deletedTitleParams),
				body: "",
				titleKey: deletedTitleKey,
				titleParams: deletedTitleParams,
				navTarget: deletedNavTarget,
				onClick: () => navigateFromNotification(deletedNavTarget),
				occurredAt: event.created_at * 1000,
			});
		} else {
			// Удаление поста (30061) едет тем же kind 5. Канал сюда не попал.
			await receivePostDeletion(ownerPubkey, dbKey, event);
		}
	} else if (event.kind === CHANNEL_BAN_KIND) {
		// Этап 33 — receiveBanAnnouncement сама проверяет авторство владельца
		// (DESIGN.md, "Приём kind 30064") — здесь только диспетчеризация. Без
		// N1-гейта — бан не "контент", read-cursor к нему не относится (тот
		// же принцип, что moderation/ban всегда 'sound' независимо от settings).
		const applied = await receiveBanAnnouncement(ownerPubkey, dbKey, event);
		if (applied && event.pubkey !== ownerPubkey) {
			const banNavTarget = { screen: "channels", channelId, subTab: "moderation" };
			const banTitleKey = "journal.channelModerationTitle";
			const banTitleParams = { channel: channelName };
			const banBodyKey = "journal.channelModerationBody";
			await notifyAndLog(ownerPubkey, dbKey, settings, "moderation", "ban", {
				title: t(banTitleKey, banTitleParams),
				body: t(banBodyKey),
				titleKey: banTitleKey,
				titleParams: banTitleParams,
				bodyKey: banBodyKey,
				navTarget: banNavTarget,
				onClick: () => navigateFromNotification(banNavTarget),
				occurredAt: event.created_at * 1000,
			});
		}
	}
}

// Этап 74 — вызывается ПОСЛЕ каждого успешно обработанного события контента ЭТОГО
// ЖЕ канала (новая версия ключа стала известна) И после каждого нового VIEW-гранта
// (refreshChannelGrantSubscription ниже) — оба момента могут разблокировать буфер.
// Однопроходно, тот же принцип, что retryBufferedGroupMessages (М3): многошаговая
// зависимость доедется следующим успешным событием, не обязана решаться сразу.
export async function retryBufferedChannelContentEvents(channelTopicHex, ownerPubkey, dbKey, settings) {
	if (!channelTopicHex) return false;
	return serializedPerChannelTopic(channelTopicHex, async () => {
		const list = pendingUndecryptedByChannel.get(channelTopicHex);
		if (!list || list.length === 0) return false;
		let anySucceeded = false;
		const stillPending = [];
		for (const entry of list) {
			try {
				await processOneChannelContentEvent(ownerPubkey, dbKey, settings, entry.event);
				anySucceeded = true;
				releaseEventCursor(ctx.connection, "channel-content", entry.event.id);
			} catch (e) {
				if (e instanceof ChannelContentNotReadyError && Date.now() - entry.firstSeenAt < CHANNEL_CONTENT_RETRY_TTL_MS) {
					stillPending.push(entry);
				} else {
					if (e instanceof ChannelContentNotReadyError) {
						console.warn("retryBufferedChannelContentEvents: событие окончательно не готово за TTL, отброшено", entry.event.id, e);
					}
					// Буфер больше не держит событие. id снимается, курсор не перешагивает метку.
					unclaimEvent(processedEventIds, ctx.connection, "channel-content", entry.event);
				}
			}
		}
		if (stillPending.length > 0) pendingUndecryptedByChannel.set(channelTopicHex, stillPending);
		else pendingUndecryptedByChannel.delete(channelTopicHex);
		return anySucceeded;
	});
}

// Живой тест 2026-10-21 — общий обработчик батча контента каналов: и основной
// подписки "channel-content", и разовой "channel-meta-prime" (см. ниже).
export async function handleChannelContentBatch(ownerPubkey, dbKey, subId, events) {
	const settings = await loadUiSettings(ownerPubkey, dbKey);
	let activityChanged = false; // этап 34, AC-12 — см. giftWrapSubscriber выше
	for (const event of events) {
		if (!isNewEvent(event.id)) continue; // redelivery при resubscribe (этап 47-довесок-4)
		try {
			await processOneChannelContentEvent(ownerPubkey, dbKey, settings, event);
			releaseEventCursor(ctx.connection, subId, event.id);
			activityChanged = true; // channels.jsx/channel.jsx перечитывают списки
			// Этап 74 — М3 для контента каналов: это событие продвинуло локальную
			// версию ключа этого канала — шанс, что ранее отложенные (из-за
			// переупорядоченной доставки grant/контент) теперь применятся.
			if (await retryBufferedChannelContentEvents(channelTopicOf(event), ownerPubkey, dbKey, settings)) {
				activityChanged = true;
			}
		} catch (e) {
			if (e instanceof ChannelContentNotReadyError) {
				// Этап 74 — локальная версия ключа канала ещё не готова (grant и
				// контент — разные подписки, relay не гарантирует порядок между
				// ними) — буферим для повторной попытки, TTL избавится от неисправимых
				// (тот же приём, что bufferUndecryptedEvent/М3 для групп выше).
				// id остаётся, пока событие в буфере: повтор с сокета не должен
				// применить комментарий второй раз. Курсор при этом не уезжает вперёд.
				bufferUndecryptedChannelEvent(event);
				ctx.connection?.holdCursor?.(subId, event.id, event.created_at);
				console.warn("refreshChannelContentSubscription: локальная версия ключа канала ещё не готова, буферизовано", event.id, e);
			} else {
				// повреждено/эпоха неизвестна — не ронять батч и не хоронить id
				unclaimEvent(processedEventIds, ctx.connection, subId, event);
			}
		}
	}
	if (activityChanged) bumpMessagingActivity();
}

let channelMetaPrimeSeq = 0;

// Живой тест 2026-10-21: новый канал ~25с висел в «Доступных» как «(без названия)»
// с «?». Переподписка "channel-content" заново тянет ВСЮ историю всех каналов,
// и метаданные нового канала ждут в общей очереди за ней. Разовый узкий REQ
// (только новые топики, только 30060/30054) уходит ПЕРВЫМ и закрывается по EOSE;
// дубли из общей переподписки отсекает isNewEvent.
export function primeNewChannelTopics(ownerPubkey, dbKey, topics) {
	const fresh = [...new Set((topics ?? []).filter((t) => typeof t === "string" && t))];
	if (!ctx.connection || fresh.length === 0) return null;
	if (!ctx.subs.channelMetaPrime) {
		ctx.subs.channelMetaPrime = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			// Курсор и удержания — на основной "channel-content": прайм лишь
			// приносит те же события раньше, а повтор после реконнекта идёт там.
			onBatch: (events) => handleChannelContentBatch(ownerPubkey, dbKey, "channel-content", events),
			onEose: (subId) => {
				try {
					ctx.subs.channelMetaPrime?.unsubscribe(subId);
				} catch {
					// соединение уже закрыто — подписка умерла вместе с ним
				}
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.channelMetaPrime.handleMessage);
	}
	const subId = `channel-meta-prime-${++channelMetaPrimeSeq}`;
	ctx.subs.channelMetaPrime.subscribe(subId, [{ "#h": fresh, kinds: [30060, 30054] }]);
	return subId;
}

// Этап 30 — kind 30060 (метаданные, channelKey-зашифрованные, replaceable) и kind 30054
// (comment allowlist) по known channelTopics. Топики меняются со временем (новые
// каналы/гранты) — переподписка тем же subId идемпотентна, тот же приём, что
// subs.groupMessage/subs.profile выше. Фильтр по тегу `h` (НЕ `channel` —
// найдено живым прогоном против strfry: NIP-12 индексирует только ОДНОБУКВЕННЫЕ теги,
// `{"#channel": [...]}` relay буквально отклоняет как "unindexed tag filter" — TECH.md
// исходно предлагал многобуквенный тег "channel", это протокольная ошибка спецификации,
// не домысел; `h` — тот же однобуквенный routing-тег, что уже используется для MLS-групп
// kind 445, естественное расширение того же паттерна на kind 30060/30061/30062/30054).
export async function refreshChannelContentSubscription(ownerPubkey, dbKey) {
	if (!ctx.connection) return;
	const topics = (await db.table("channels").where("ownerPubkey").equals(ownerPubkey).toArray()).map((r) => r.channelTopic);
	if (topics.length === 0) return;

	if (!ctx.subs.channelContent) {
		ctx.subs.channelContent = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: (events) => handleChannelContentBatch(ownerPubkey, dbKey, "channel-content", events),
		});
		ctx.connection.addMessageHandler(ctx.subs.channelContent.handleMessage);
	}
	// ТЗ редизайн канала A: 30067 явно в списке kinds топика (рядом с 30061/30062/30063).
	// limit — последняя страница и живой хвост. Старее дочитывает разовый обход, не этот REQ.
	ctx.subs.channelContent.subscribe("channel-content", [{ "#h": topics, kinds: CHANNEL_HISTORY_KINDS, limit: HISTORY_PAGE_SIZE }]);
	scheduleChannelHistoryBackfill(ownerPubkey, dbKey, topics);
}
