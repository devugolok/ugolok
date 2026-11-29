// Отдел «конверты» (gift wrap, kind 1059 #p:[я]): развернуть NIP-59 и передать rumor обработчику
// по его kind — таблица «тип → обработчик» вместо цепочки if (transport-decomposition.md, шаг 11;
// «контроллер прерываний + таблица векторов»). Логика каждой ветки перенесена из transport.js как есть.
// Отделы не импортируют друг друга: подписку и буфер чатов (routes/chat.js) передаёт вызывающий в deps.
import { ctx } from "../ctx.js";
import { processedEventIds } from "../event-gate.js";
import { usernameFor, truncateForNotification, channelNameFor } from "../notify-text.js";
import { decodeBase64, fetchProfiles, fetchDeviceKeyPackages } from "../queries.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { unwrap as nip59Unwrap } from "../../../../core/crypto/nip59.js";
import { db } from "../../../../core/store/database.js";
import { CONTACT_REQUEST_KIND, CONTACT_ACCEPTED_KIND, CONTACT_REJECTED_KIND, ACQUAINT_CANCELLED_KIND, CONTACT_REMOVED_KIND, CHAT_OPEN_REQUEST_KIND } from "../../../../domain/contacts/requests.js";
import { DISCOVERY_REPORT_KIND, receiveDiscoveryReport } from "../../../../domain/discovery/reports.js";
import { acceptWelcome, drainPendingOutgoingMessages, computeGroupId, ensureChatEstablished } from "../../../../domain/messaging/chat.js";
import { notePeerActivity } from "../../../../domain/messaging/peer-presence.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isKnownContact, storeInboxRequest, inboxDedupKey, suppressInboxForExistingChat } from "../../../../domain/messaging/inbox-requests.js";
import { recordContactDiag } from "../../../../domain/contacts/contact-diagnostics.js";
import { retryWithDelays } from "../../../../domain/messaging/retry-delays.js";
import { bumpMessagingActivity } from "../../chats.js";
import { ensureProfilesFetched, handleIncomingContactRumor } from "../../contacts.js";
import { navigateFromNotification } from "../../notification-nav.js";
import { applyChannelUnviewRumor } from "../../../../domain/content/channel-visibility.js";
import { FILE_SHARE_REVOKE_KIND } from "../../../../domain/files/share.js";
import { applyIncomingShareRevoke } from "../../mounts.js";
import { isBeforeChatDeletion, welcomeIsOldDeletedChat } from "../../../../domain/messaging/chat-tombstone.js";
import { CHANNEL_SUBSCRIBE_REQUEST_KIND, CHANNEL_UNSUBSCRIBE_REQUEST_KIND, CHANNEL_UNVIEW_KIND, CHANNEL_OLD_HISTORY_UNAVAILABLE_KIND, handleIncomingSubscribeRequest, handleIncomingUnsubscribeRequest } from "../../../../domain/content/channel-access.js";
import { CHANNEL_REPORT_KIND, receiveReport } from "../../../../domain/content/moderation.js";
import { loadUiSettings } from "../../../../domain/settings/ui-settings.js";
import { notifyAndLog } from "../../../../domain/notifications/journal.js";
import { t } from "../../i18n.js";
import { fromEncryptedRow } from "../../../../core/store/encrypted-table.js";

// Обработка сигнала подписки/отписки у владельца канала: единственный сбой (relay мигнул
// при публикации allowlist) раньше терялся молча — событие уже помечено обработанным
// (isNewEvent), а общий catch в onBatch глотал ошибку, и запрос жил до перезагрузки
// приложения. Теперь неудача повторяется в фоне (не блокируя батч); итог — только
// счётчик подписчиков у владельца, права писать от него не зависят.
const SUBSCRIPTION_SIGNAL_RETRY_DELAYS_MS = [3000, 10000, 30000];
async function runSubscriptionSignal(handler) {
	const epoch = ctx.session.token();
	try {
		await handler();
		return;
	} catch {
		// продолжаем фоновыми повторами ниже
	}
	(async () => {
		for (const delay of SUBSCRIPTION_SIGNAL_RETRY_DELAYS_MS) {
			await new Promise((resolve) => setTimeout(resolve, delay));
			if (!ctx.session.isLive(epoch)) return;
			try {
				await handler();
				if (!ctx.session.isLive(epoch)) return;
				bumpMessagingActivity();
				return;
			} catch {
				// следующая попытка
			}
		}
	})();
}

// Обработчик вернул SKIP — событие НЕ помечается обработанным (раньше — `continue` внутри ветки):
// Welcome до удаления переписки и повтор уже принятого Welcome. true — экраны надо разбудить.
const SKIP = Symbol("skip");

// 444 — MLS Welcome: свой другой девайс, известный контакт или незнакомец (заявка во входящие).
async function onWelcome({ rumor, pubkeyHex, privKey, dbKey, publish, settings, deps }) {
	let activity = false;
	// Welcome от МОЕГО ЖЕ identity (rumor.pubkey === я) — это sibling-устройство
	// (DESIGN.md, "Этап 25", раздел 1), не новый контакт: rumor.pubkey не годится
	// как "с кем этот 1:1-чат" (это тоже я) — читаем contactPubkey из тега,
	// который devices.js кладёт именно для этого случая.
	const contactTag = rumor.tags.find((t) => t[0] === "contact");
	const isSibling = rumor.pubkey === pubkeyHex;
	const welcomeContactPubkey = isSibling && contactTag ? contactTag[1] : rumor.pubkey;
	// Этап 5 (MESSAGE-DELIVERY-TZ.md, З5.7) — "поколение" разговора, см.
	// chat.js createGroupAndSendWelcome/acceptWelcome. 0 по умолчанию —
	// старый формат без тега (обратная совместимость), обычный первый
	// Welcome тоже несёт 0, если ни разу не пересоздавали.
	const genTag = rumor.tags.find((t) => t[0] === "gen");
	const welcomeGeneration = genTag ? Number(genTag[1]) || 0 : 0;
	// Переписка с этим человеком удалена «навсегда»: Welcome, созданный до удаления
	// (relay передоставляет всю историю при перезапуске), не принимаем — ни как чат,
	// ни как «незнакомец хочет написать». Более свежий Welcome (разговор начат
	// заново) проходит.
	if (await isBeforeChatDeletion(pubkeyHex, welcomeContactPubkey, rumor.created_at)) return SKIP;
	// created_at новее удаления и у добавления устройства в старую группу, и у
	// повторного Welcome. Поколение отличает их от разговора, начатого заново.
	if (await welcomeIsOldDeletedChat(pubkeyHex, welcomeContactPubkey, welcomeGeneration)) return SKIP;
	// DESIGN.md, "Этап 25", раздел 4 (AC-IB-01) — Welcome от НЕ-контакта не
	// принимается автоматически: siblings всегда доверены (это я же), уже
	// известные контакты — ожидаемый разговор, настоящий незнакомец — в inbox,
	// без создания MLS-группы, пока пользователь не примет решение явно.
	if (!isSibling) await notePeerActivity(pubkeyHex, rumor.pubkey, rumor.created_at);
	if (isSibling || (await isKnownContact(pubkeyHex, welcomeContactPubkey))) {
		try {
			await acceptWelcome(pubkeyHex, dbKey, welcomeContactPubkey, decodeBase64(rumor.content), welcomeGeneration);
		} catch (err) {
			if (isSibling || err?.key !== "errors.welcomeForRetiredKey") throw err;
			// Известный контакт, но Welcome выписан на ключ, которого на этом
			// устройстве нет. Раньше исключение глоталось, событие снималось с
			// seen и приходило снова — в чате тишина, а клик по контакту не
			// объяснял, почему переписки нет. Кладём в заявки с пометкой, чтобы
			// экран чата предложил начать разговор заново, и не крутим одно и
			// то же событие бесконечно.
			// Разговор уже восстановлен зеркалом или группой — карточка «старый ключ»
			// поверх готового чата не нужна. Новое приглашение без истории остаётся.
			if (await suppressInboxForExistingChat(pubkeyHex, dbKey, welcomeContactPubkey, { privKey, publish })) return true;
			await storeInboxRequest(pubkeyHex, dbKey, welcomeContactPubkey, decodeBase64(rumor.content), rumor.created_at, welcomeGeneration, { unreadable: true });
			await ensureProfilesFetched([welcomeContactPubkey], fetchProfiles).catch(() => {});
			const staleTitleKey = "journal.staleWelcomeTitle";
			const staleBodyKey = "journal.staleWelcomeBody";
			const staleBodyParams = { username: usernameFor(welcomeContactPubkey) };
			const staleNav = { screen: "messages", contactPubkey: welcomeContactPubkey };
			await notifyAndLog(pubkeyHex, dbKey, settings, "inbox", null, {
				title: t(staleTitleKey),
				body: t(staleBodyKey, staleBodyParams),
				titleKey: staleTitleKey,
				bodyKey: staleBodyKey,
				bodyParams: staleBodyParams,
				dedupKey: inboxDedupKey(welcomeContactPubkey),
				navTarget: staleNav,
				onClick: () => navigateFromNotification(staleNav),
				occurredAt: rumor.created_at * 1000,
			});
			return true;
		}
		// Более свежий Welcome мог сменить мёртвый: заявка больше не нужна.
		await db.table("inboxRequests").delete([pubkeyHex, welcomeContactPubkey]);
		await deps.refreshGroupMessageSubscription(pubkeyHex, privKey, dbKey, publish);
		// Этап 73.3 — И3/И4: группа только что появилась (либо через sibling-
		// Welcome от моего же другого устройства — И4, либо через Welcome от
		// контакта-коммиттера — И3) — отправляем всё, что копилось в очереди,
		// пока группы не было (CONTRACTS.md/DESIGN.md "Этап 73.3").
		await drainPendingOutgoingMessages(pubkeyHex, privKey, dbKey, welcomeContactPubkey, publish);
		// Этап 3 (З3.3) — группа только что появилась: любые 445 этой группы,
		// пришедшие РАНЬШЕ этого Welcome, уже лежат в буфере (bufferUndecryptedEvent
		// выше в subs.groupMessage) — ретраим сразу, не дожидаясь СЛЕДУЮЩЕГО
		// живого 445 этой же группы (который может не прийти ещё долго).
		const welcomeGroupIdHex = bytesToHex(computeGroupId(pubkeyHex, welcomeContactPubkey));
		if (await deps.retryBufferedGroupMessages(welcomeGroupIdHex, pubkeyHex, privKey, dbKey, publish, settings)) {
			activity = true;
		}
	} else {
		// Контакт удалён, а переписка осталась: relay передоставляет ТОТ ЖЕ Welcome, по
		// которому группа уже принята, — это не новый «незнакомец хочет написать».
		// Настоящий новый запрос (поколение выше принятого или группы нет) проходит.
		const knownGroupRaw = await db.table("mlsGroups").get([pubkeyHex, bytesToHex(computeGroupId(pubkeyHex, welcomeContactPubkey))]);
		if (knownGroupRaw && welcomeGeneration <= (fromEncryptedRow(knownGroupRaw, dbKey).generation ?? 0)) return SKIP;
		if (await suppressInboxForExistingChat(pubkeyHex, dbKey, welcomeContactPubkey, { privKey, publish })) return true;
		await storeInboxRequest(pubkeyHex, dbKey, welcomeContactPubkey, decodeBase64(rumor.content), rumor.created_at, welcomeGeneration);
		// Этап 47-довесок-3 — найденный пробел: заявка (MLS Welcome) от НЕЗНАКОМЦА
		// раньше попадала в inbox БЕЗ единого уведомления вовсе (только activityChanged,
		// заметно лишь если пользователь уже был на вкладке "Сообщения"). Профиль
		// незнакомца обычно ещё не закэширован — та же оговорка, что usernameFor.
		// dedupKey — повтор того же отправителя, пока заявка жива, обновляет
		// запись Журнала и не ставит новый тост (стена из дюжины одинаковых).
		await ensureProfilesFetched([welcomeContactPubkey], fetchProfiles).catch(() => {});
		const strangerTitleKey = "journal.strangerRequestTitle";
		const strangerBodyKey = "journal.strangerRequestBody";
		const strangerBodyParams = { username: usernameFor(welcomeContactPubkey) };
		const strangerNav = { screen: "messages", contactPubkey: welcomeContactPubkey };
		await notifyAndLog(pubkeyHex, dbKey, settings, "inbox", null, {
			title: t(strangerTitleKey),
			body: t(strangerBodyKey, strangerBodyParams),
			titleKey: strangerTitleKey,
			bodyKey: strangerBodyKey,
			bodyParams: strangerBodyParams,
			dedupKey: inboxDedupKey(welcomeContactPubkey),
			navTarget: strangerNav,
			onClick: () => navigateFromNotification(strangerNav),
			occurredAt: rumor.created_at * 1000,
		});
	}
	activity = true; // этап 27, находка 2 — UI (chat.jsx) узнаёт о новом Welcome/inbox-запросе
	return activity;
}

// Заявки и ответы контактов (3001/3004/3005/3006/3014).
async function onContactRumor({ rumor, pubkeyHex }) {
	// Этап 49 — единая маршрутизация в contact-runtime.js (Map состояний +
	// FSM, contact-fsm.js): I1/I2 внутри reduce() САМИ решают, применять ли
	// событие (redelivery старого/уже решённого — игнор) — раньше именно
	// отсутствие этой проверки здесь было причиной обеих найденных пользователем
	// багов (лавина повторных заявок, дублирование во входящих+контактах).
	// Уведомления теперь идут через LOG_JOURNAL -> onJournal (contacts.js),
	// не отсюда — профиль должен быть закэширован ДО dispatch (там же usernameFor).
	await ensureProfilesFetched([rumor.pubkey], fetchProfiles).catch(() => {});
	await notePeerActivity(pubkeyHex, rumor.pubkey, rumor.created_at);
	await handleIncomingContactRumor(rumor);
	return true; // этап 27, находка 2 — contacts.jsx узнаёт об изменении
}

const CHAT_OPEN_RETRY_DELAYS_MS = [30_000, 120_000, 600_000];

// 3012 — собеседник просит начать разговор (я коммиттер пары).
async function onChatOpenRequest({ rumor, pubkeyHex, privKey, dbKey, publish, deps }) {
	// Этап 4 (MESSAGE-DELIVERY-TZ.md, вариант A) — не-коммиттер (проигравший
	// И3, chat.js) попросил начать разговор, потому что сам не имеет права
	// впервые создать группу. Действуем, ТОЛЬКО если отправитель уже
	// подтверждённый контакт — тот же гейт, что И3 применяет с его стороны
	// (холодных незнакомцев этот сигнал вообще не касается: И3-гейт для них
	// не срабатывает, sendChatMessageAction не шлёт им этот rumor). Если я
	// уже коммиттер этой пары — ensureChatEstablished создаст группу и
	// пошлёт Welcome, НИЧЕГО не отправляя как сообщение — драйн ЕГО
	// собственной очереди (там, откуда пришёл сигнал) произойдёт на его
	// стороне после acceptWelcome, как обычно. Идемпотентна (withGroupLock +
	// "группа уже есть — no-op") — повторный сигнал/гонка с уже начавшейся
	// другим путём группой не создают вторую (приёмка Этапа 4, "два сигнала
	// подряд создают ровно одну группу").
	if (!(await isKnownContact(pubkeyHex, rumor.pubkey))) {
		// Раньше молча: «собеседник просит чат, а у меня тишина» нельзя было разобрать.
		const row = await db.table("contactRelationships").get([pubkeyHex, rumor.pubkey]);
		recordContactDiag("chat-open-ignored", rumor.pubkey, `не контакт: ${row?.state ?? "нет записи"}`);
		console.warn("giftWrapSubscriber: chat-open-request от не-контакта, игнор", rumor.pubkey, row?.state ?? "нет записи");
		return true;
	}
	const attempt = async () => {
		await ensureChatEstablished(pubkeyHex, privKey, dbKey, rumor.pubkey, publish, fetchDeviceKeyPackages);
		await deps.refreshGroupMessageSubscription(pubkeyHex, privKey, dbKey, publish);
	};
	try {
		await attempt();
	} catch (e) {
		// Ожидание (я не коммиттер / ждём своё другое устройство) повтором
		// этого же 3012 не лечится. Настоящий сбой — нет: внешний catch
		// снимет id с seen, и следующий вход попробует снова. Иначе
		// просроченный ключ помечал событие обработанным навсегда.
		if (e?.key === "errors.noLiveKeyPackage") {
			// У собеседника просрочены ключи устройства: он опубликует свежие, когда откроет
			// Уголок. Само 3012 повторно не придёт, поэтому пробуем сами с растущей паузой.
			recordContactDiag("chat-open-no-live-key", rumor.pubkey, "ключи просрочены, повтор через 30 с / 2 мин / 10 мин");
			console.warn("giftWrapSubscriber: chat-open-request — у собеседника нет живого ключа, повторим позже", rumor.pubkey);
			retryWithDelays(
				async () => {
					if (!(await isKnownContact(pubkeyHex, rumor.pubkey))) return;
					await attempt();
				},
				(err) => err?.key === "errors.noLiveKeyPackage",
				CHAT_OPEN_RETRY_DELAYS_MS,
			);
		} else if (e?.key?.startsWith("errors.awaiting")) {
			console.warn("giftWrapSubscriber: chat-open-request ждёт другого участника", rumor.pubkey, e);
		} else {
			throw e;
		}
	}
	return true;
}

// 3002 — подписка на мой канал.
async function onChannelSubscribeRequest({ rumor, pubkeyHex, privKey, dbKey, publish }) {
	// Этап 30 — владелец канала автоматически подтверждает COMMENT-доступ
	// (group-видимость уже была его решением при создании канала).
	const channelIdTag = rumor.tags.find((t) => t[0] === "channel_id");
	if (channelIdTag) {
		await runSubscriptionSignal(() => handleIncomingSubscribeRequest(pubkeyHex, privKey, dbKey, channelIdTag[1], rumor.pubkey, publish));
	}
	return true; // channels.jsx узнаёт о новом подписчике
}

// 3013 — отписка от моего канала.
async function onChannelUnsubscribeRequest({ rumor, pubkeyHex, privKey, dbKey, publish }) {
	// Симметрично подписке: владелец убирает человека из списка подписчиков.
	const channelIdTag = rumor.tags.find((t) => t[0] === "channel_id");
	if (channelIdTag) {
		await runSubscriptionSignal(() => handleIncomingUnsubscribeRequest(pubkeyHex, privKey, dbKey, channelIdTag[1], rumor.pubkey, publish));
	}
	return true;
}

// 3015 — отзыв общей папки. Слух уже развёрнут, pubkey — владелец доли.
async function onShareRevoke({ rumor, pubkeyHex, dbKey }) {
	await applyIncomingShareRevoke(pubkeyHex, dbKey, rumor);
	return true;
}

// 3007 — отзыв VIEW канала (rumor, не событие в events).
async function onChannelUnview({ rumor, pubkeyHex, dbKey }) {
	// Этап 74 — найдено живой проверкой (CONTRACTS.md/DESIGN.md "Этап 74"):
	// приватное уведомление об отзыве VIEW (revokeViewFromMember) — rumor уже
	// развёрнут и аутентифицирован (rumor.pubkey проверен nip59.unwrap, F-EV-05),
	// applyChannelUnviewRumor сама сверяет его с реальным владельцем канала.
	await applyChannelUnviewRumor(pubkeyHex, dbKey, rumor);
	return true; // channels.jsx узнаёт, что канал исчез
}

// 3009 — «старые комментарии недоступны» (только уведомление).
async function onChannelOldHistoryUnavailable({ rumor, pubkeyHex, dbKey }) {
	// Этап 74 — найдено живой проверкой (второй заход, "канал вернулся, но
	// пуст"): чисто информационное уведомление (channel-visibility.js's
	// notifyOldHistoryUnavailableIfNeeded) — ничего локально не мутирует,
	// только объясняет пользователю, ПОЧЕМУ часть комментариев не появится
	// (криптографически неразрешимо, см. её же комментарий). category
	// "moderation" — тот же принцип, что channelDeletedTitle/бан ниже:
	// принудительная доставка (settings не должны молча спрятать причину
	// "почему канал выглядит неполным").
	const settings = await loadUiSettings(pubkeyHex, dbKey);
	let hOldHistoryChannelId;
	try {
		({ channelId: hOldHistoryChannelId } = JSON.parse(rumor.content));
	} catch {
		hOldHistoryChannelId = null;
	}
	if (hOldHistoryChannelId) {
		const channelRowRaw = await db.table("channels").get([pubkeyHex, hOldHistoryChannelId]);
		const oldHistoryChannelName = channelRowRaw ? fromEncryptedRow(channelRowRaw, dbKey).name || "канал без названия" : "канал без названия";
		const oldHistoryNavTarget = { screen: "channels", channelId: hOldHistoryChannelId, subTab: "posts" };
		const oldHistoryTitleKey = "journal.oldHistoryUnavailableTitle";
		const oldHistoryBodyKey = "journal.oldHistoryUnavailableBody";
		const oldHistoryBodyParams = { channel: oldHistoryChannelName };
		await notifyAndLog(pubkeyHex, dbKey, settings, "moderation", "ban", {
			title: t(oldHistoryTitleKey),
			body: t(oldHistoryBodyKey, oldHistoryBodyParams),
			titleKey: oldHistoryTitleKey,
			bodyKey: oldHistoryBodyKey,
			bodyParams: oldHistoryBodyParams,
			navTarget: oldHistoryNavTarget,
			onClick: () => navigateFromNotification(oldHistoryNavTarget),
			occurredAt: rumor.created_at * 1000,
		});
	}
}

// 3003 — жалоба в моём канале.
async function onChannelReport({ rumor, pubkeyHex, dbKey, settings }) {
	// Этап 33 — жалоба/авто-репорт игнора, приватно владельцу. reporterPubkey —
	// ИЗ unwrap (rumor.pubkey), не из тега (тот же принцип, что везде).
	const reportChannelId = rumor.tags.find((t) => t[0] === "channel_id")?.[1];
	await receiveReport(pubkeyHex, dbKey, {
		reporterPubkey: rumor.pubkey,
		channelId: reportChannelId,
		targetPubkey: rumor.tags.find((t) => t[0] === "target")?.[1],
		contentType: rumor.tags.find((t) => t[0] === "content_type")?.[1],
		contentId: rumor.tags.find((t) => t[0] === "content_id")?.[1],
		contentText: rumor.content,
		reason: rumor.tags.find((t) => t[0] === "reason")?.[1],
		createdAt: rumor.created_at,
	});
	// Этап 47 — "reports" единственная moderation-подкатегория, ставшая
	// настраиваемой (бан/warn/delete по-прежнему принудительны, см. notifier.js).
	{
		const reportTitleKey = "journal.reportTitle";
		const reportTitleParams = { channel: await channelNameFor(pubkeyHex, dbKey, reportChannelId) };
		await notifyAndLog(pubkeyHex, dbKey, settings, "moderation", "reports", {
			title: t(reportTitleKey, reportTitleParams),
			body: truncateForNotification(rumor.content),
			titleKey: reportTitleKey,
			titleParams: reportTitleParams,
			navTarget: { screen: "channels", channelId: reportChannelId, subTab: "moderation" },
			onClick: () => navigateFromNotification({ screen: "channels", channelId: reportChannelId, subTab: "moderation" }),
			occurredAt: rumor.created_at * 1000,
		});
	}
	return true; // ModerationPanel узнаёт о новой жалобе
}

// 3010 — жалоба на анкету «Кто здесь» (только админ).
async function onDiscoveryReport({ rumor, pubkeyHex, dbKey }) {
	// CONTRACTS.md §DISCOVERY, T9 — 1-в-1 с CHANNEL_REPORT_KIND выше:
	// reporterPubkey ИЗ unwrap (rumor.pubkey), не из тега. Приходит сюда
	// ТОЛЬКО если этот аккаунт === BUILD_ADMIN_PUBKEY (иначе gift-wrap
	// адресован не ему и не расшифровался бы вовсе) — доп. проверки не
	// нужны. Ревью-панель — вне скоупа этого этапа, только приём+запись.
	let discoverySnapshot = null;
	try {
		discoverySnapshot = JSON.parse(rumor.content);
	} catch {
		discoverySnapshot = null;
	}
	await receiveDiscoveryReport(pubkeyHex, dbKey, {
		reporterPubkey: rumor.pubkey,
		targetPubkey: rumor.tags.find((t) => t[0] === "target")?.[1],
		reason: rumor.tags.find((t) => t[0] === "reason")?.[1],
		snapshot: discoverySnapshot,
		createdAt: rumor.created_at,
	});
}

// Таблица «kind rumor → обработчик». Неизвестный kind (будущий) — пропускается и помечается обработанным.
export const GIFT_WRAP_ROUTES = new Map([
	[444, onWelcome],
	[CONTACT_REQUEST_KIND, onContactRumor],
	[CONTACT_ACCEPTED_KIND, onContactRumor],
	[CONTACT_REJECTED_KIND, onContactRumor],
	[ACQUAINT_CANCELLED_KIND, onContactRumor],
	[CONTACT_REMOVED_KIND, onContactRumor],
	[CHAT_OPEN_REQUEST_KIND, onChatOpenRequest],
	[CHANNEL_SUBSCRIBE_REQUEST_KIND, onChannelSubscribeRequest],
	[CHANNEL_UNSUBSCRIBE_REQUEST_KIND, onChannelUnsubscribeRequest],
	[CHANNEL_UNVIEW_KIND, onChannelUnview],
	[FILE_SHARE_REVOKE_KIND, onShareRevoke],
	[CHANNEL_OLD_HISTORY_UNAVAILABLE_KIND, onChannelOldHistoryUnavailable],
	[CHANNEL_REPORT_KIND, onChannelReport],
	[DISCOVERY_REPORT_KIND, onDiscoveryReport],
]);

// DESIGN.md, этап 24, п.6 — ПЕРВАЯ в проекте подписка не по "authors: [я]",
// а по адресату: входящие gift wrap (kind 1059, #p: [я]). Один REQ, диспетчеризация
// по kind развёрнутого rumor — Welcome (444, MLS) и contact-request (3001) делят
// один и тот же механизм доставки (NIP-59), не два разных.
// deps: { publish, refreshGroupMessageSubscription, retryBufferedGroupMessages } — от вызывающего.
export function startGiftWrapSubscription(pubkeyHex, privKey, dbKey, verifyBatch, deps) {
	const { publish } = deps;
	const giftWrapSubscriber = createSubscriber(ctx.connection, {
		verifyBatch,
		onBatch: async (events) => {
			const settings = await loadUiSettings(pubkeyHex, dbKey);
			// НАЙДЕНО ЖИВЫМ ЗАМЕРОМ (этап 34, AC-12): bumpMessagingActivity() на КАЖДОЕ
			// событие батча триггерит React/Preact useEffect в открытых экранах (напр.
			// contacts.jsx перечитывает всю таблицу на каждый бамп) — при батче в 1000
			// событий это O(N²) поведение (N перечитываний растущей таблицы), а не N
			// независимых O(1) операций. Один бамп на весь батч даёт ТОТ ЖЕ эффект
			// с точки зрения UI (экран узнаёт "что-то обновилось"), но за O(N), не O(N²).
			let activityChanged = false;
			for (const event of events) {
				// Успех помечает id. Сбой своего rumor — нет: пул к этому моменту уже
				// занёс id в seenEventIds, без forgetSeen повторный REQ до обработчика
				// не дойдёт. Чужой/битый wrap помечен навсегда, повторять нечего.
				if (processedEventIds.has(event.id)) continue;
				let rumor;
				try {
					rumor = nip59Unwrap(event, privKey);
				} catch {
					processedEventIds.add(event.id);
					continue;
				}
				try {
					const route = GIFT_WRAP_ROUTES.get(rumor.kind);
					if (route) {
						const outcome = await route({ event, rumor, pubkeyHex, privKey, dbKey, publish, settings, deps });
						if (outcome === SKIP) continue;
						if (outcome) activityChanged = true;
					}
					// иначе — будущий kind, discard
					processedEventIds.add(event.id);
				} catch {
					// Свой rumor не съедаем. Следующая доставка (реконнект без since) обязана
					// дойти сюда снова. Из catch подписку заново не открываем.
					ctx.connection.forgetSeen?.("incoming-giftwrap", event.id);
				}
			}
			if (activityChanged) bumpMessagingActivity();
		},
	});
	ctx.connection.addMessageHandler(giftWrapSubscriber.handleMessage);
	giftWrapSubscriber.subscribe("incoming-giftwrap", [{ "#p": [pubkeyHex], kinds: [1059] }]);
}
