// Отдел «личные чаты»: сообщения групп MLS (kind 445), буфер «пришло рано» и его повторы,
// объявления устройств. Вынесено из transport.js без изменений (transport-decomposition.md,
// шаги 4–10); соединение, проверка подписей и слоты подписчиков — через ctx.
import { ctx } from "../ctx.js";
import { notifyGroupsMayHaveChanged } from "../../../../domain/push/registration.js";
import { notifyWebhookGroupsMayHaveChanged } from "../../../../domain/push/webhook.js";
import { receiveLamportTick } from "../lamport.js";
import { usernameFor, truncateForNotification } from "../notify-text.js";
import { processedEventIds, isNewEvent, pendingUndecryptedByGroup, UNDECRYPTED_RETRY_TTL_MS, groupIdOf, bufferUndecryptedEvent } from "../event-gate.js";
import { decodeBase64, fetchProfiles } from "../queries.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { db } from "../../../../core/store/database.js";
import { receiveGroupMessageEvent, recordGroupDecryptFailure, recordUndeliverableEvent, StaleEpochEnvelopeError, armPeerCursorAck } from "../../../../domain/messaging/chat.js";
import { notePeerActivity } from "../../../../domain/messaging/peer-presence.js";
import { handleDeviceAnnounce, flushDueDeviceJoins } from "../../../../domain/messaging/devices.js";
import { applyIncomingDeletionIfMarker } from "../../../../domain/messaging/deletions.js";
import { applyIncomingEditIfMarker } from "../../../../domain/messaging/edits.js";
import { applyIncomingReactionIfMarker } from "../../../../domain/messaging/reactions.js";
import { bumpMessagingActivity } from "../../chats.js";
import { ensureProfilesFetched } from "../../contacts.js";
import { navigateFromNotification } from "../../notification-nav.js";
import { loadUiSettings } from "../../../../domain/settings/ui-settings.js";
import { isChatContentRead } from "../../../../domain/messaging/read-status.js";
import { notifyAndLog } from "../../../../domain/notifications/journal.js";
import { record as traceDelivery } from "../../../../core/diag/delivery-trace.js";
import { t } from "../../i18n.js";
import { fromEncryptedRow } from "../../../../core/store/encrypted-table.js";
import { releaseEventCursor, unclaimEvent } from "../../event-claim.js";
import { backfillHistory, historyStreamKey } from "../../../../core/sync/history-backfill.js";
import { HISTORY_PAGE_SIZE } from "../../../../core/sync/history-page.js";

// Повторный refresh на каждую отправку не должен заново листать историю.
let ingestGroupMessages = async () => {};
const groupHistoryInflight = new Map();

function scheduleGroupHistoryBackfill(ownerPubkey, groupIds) {
	if (!ctx.connection || groupIds.length === 0) return;
	const stream = historyStreamKey("groups", groupIds);
	if (groupHistoryInflight.has(stream)) return;
	const job = backfillHistory({
		connection: ctx.connection,
		ownerPubkey,
		stream,
		filter: { "#h": groupIds, kinds: [445] },
		verifyBatch: ctx.verifyBatch,
		throwOnFirstError: false,
		onPage: (events) => ingestGroupMessages(events),
	})
		.catch((e) => {
			console.warn("refreshGroupMessageSubscription: постраничная история не дочитана, продолжим в следующий раз", e);
		})
		.finally(() => {
			groupHistoryInflight.delete(stream);
		});
	groupHistoryInflight.set(stream, job);
}

// DESIGN.md, этап 24, п.5 — подписка на входящие kind 445 по #h (не authors —
// отправитель эфемерный на каждое сообщение). Вызывается при коннекте (восстановить
// уже установленные чаты после reload) и при каждом новом Welcome (новый чат).
// Пересоздание REQ с обновлённым списком тегов — простая, не инкрементальная схема (MVP).
// privKey/publish (правка контракта этапа 25) — нужны, чтобы receiveGroupMessageEvent
// Этап 73.4 — вынесено из onBatch (было инлайн) БЕЗ ИЗМЕНЕНИЯ логики —
// переиспользуется И основным циклом, И retryBufferedGroupMessages ниже,
// без дублирования (lamport tick, deletion/edit-маркер, уведомление).
export async function processOneGroupMessageEvent(ownerPubkey, privKey, dbKey, publish, settings, event) {
	const receivedResult = await receiveGroupMessageEvent(ownerPubkey, privKey, dbKey, event, publish);
	// Найдено реальным использованием — синхронизация Lamport-часов на входящее
	// (иначе часы двух сторон расходятся, причинный порядок сортировки ломается).
	if (receivedResult) await receiveLamportTick(ownerPubkey, receivedResult.lamportTs);
	if (receivedResult) {
		armPeerCursorAck(ownerPubkey, privKey, dbKey, receivedResult.contactPubkey, publish);
	}
	// DESIGN.md, "Этап 25", раздел 5 — delete-маркер поверх уже расшифрованного
	// application-message; no-op (false), если это обычное сообщение/control.
	const wasDeletion = await applyIncomingDeletionIfMarker(ownerPubkey, dbKey, event, receivedResult);
	// DESIGN.md, "Этап 27-довесок-6" — edit-маркер, тот же принцип; порядок с
	// deletion неважен (разные префиксы, взаимоисключающие no-op на чужом маркере).
	const wasEdit = await applyIncomingEditIfMarker(ownerPubkey, dbKey, event, receivedResult);
	// Реакция на сообщение — тот же принцип (domain/messaging/reactions.js): применяется к целевой строке.
	const wasReaction = await applyIncomingReactionIfMarker(ownerPubkey, dbKey, event, receivedResult);
	// Этап 34 — уведомление только на ОБЫЧНОЕ новое сообщение, не на служебные
	// delete/edit-маркеры (иначе пользователь получал бы уведомление на удаление
	// собственного же сообщения собеседником).
	// Этап 50 (N1) — тот же класс redelivery, что isNewEvent защищает только НА ЭТУ
	// сессию; chatSyncState.lastReadLamportTs уже синхронизирован с других
	// устройств/сессий к этому моменту (rebuildReadStatus в начале connect()) —
	// гасит уведомление о сообщении, уже прочитанном где угодно, включая ДО релогина.
	if (
		receivedResult &&
		!wasDeletion &&
		!wasEdit &&
		!wasReaction &&
		!(await isChatContentRead(ownerPubkey, receivedResult.contactPubkey, receivedResult.lamportTs))
	) {
		await ensureProfilesFetched([receivedResult.contactPubkey], fetchProfiles).catch(() => {});
		const messageNavTarget = { screen: "messages", contactPubkey: receivedResult.contactPubkey };
		const newMsgTitleKey = "journal.newMessageTitle";
		const newMsgTitleParams = { username: usernameFor(receivedResult.contactPubkey) };
		await notifyAndLog(
			ownerPubkey,
			dbKey,
			settings,
			"messages",
			null,
			{
				title: t(newMsgTitleKey, newMsgTitleParams),
				// Markdown-этап E — раньше сырой текст без обрезки и без снятия
				// markdown-синтаксиса шёл в тело уведомления напрямую.
				body: truncateForNotification(receivedResult.text),
				titleKey: newMsgTitleKey,
				titleParams: newMsgTitleParams,
				navTarget: messageNavTarget,
				onClick: () => navigateFromNotification(messageNavTarget),
				occurredAt: event.created_at * 1000,
			},
			receivedResult.contactPubkey,
		);
	}
}

// Этап 73.4 — М3: вызывается ПОСЛЕ каждого успешно обработанного kind:445
// ЭТОЙ ЖЕ группы (control-commit или обычное сообщение — оба продвигают
// локальную эпоху, оба могут разблокировать буфер). Однопроходно — не до
// опустошения за один вызов: многошаговая зависимость (буферное A зависит
// от буферного B, который сам ещё не пришёл) доедется СЛЕДУЮЩИМ успешным
// событием этой же группы, не обязана решаться сразу.
export async function retryBufferedGroupMessages(groupIdHex, ownerPubkey, privKey, dbKey, publish, settings) {
	const list = pendingUndecryptedByGroup.get(groupIdHex);
	if (!list || list.length === 0) return false;
	// Этап 3 (З3.3) — буфер теперь принимает и "нет группы" (не только сбой
	// расшифровки, см. subs.groupMessage выше). Если группы ВСЁ ЕЩЁ нет,
	// processOneGroupMessageEvent молча no-op'нется (receiveGroupMessageEvent
	// возвращает null, не бросает) — без этой проверки ложное anySucceeded=true
	// удаляло бы запись из буфера НАВСЕГДА при первой же попытке, даже не
	// доставив её, стоит группе появиться позже.
	const groupExists = !!(await db.table("mlsGroups").get([ownerPubkey, groupIdHex]));
	let anySucceeded = false;
	const stillPending = [];
	for (const entry of list) {
		if (!groupExists) {
			if (Date.now() - entry.firstSeenAt < UNDECRYPTED_RETRY_TTL_MS) {
				stillPending.push(entry);
			} else {
				traceDelivery("undeliverable", { eventId: entry.event.id, groupIdHex, reason: "no-group-ttl" });
				console.warn("retryBufferedGroupMessages: группа так и не появилась за TTL, событие отброшено", entry.event.id);
				await recordUndeliverableEvent(ownerPubkey, entry.event.id, groupIdHex, "no-group-ttl", entry.firstSeenAt, dbKey);
			}
			continue;
		}
		try {
			await processOneGroupMessageEvent(ownerPubkey, privKey, dbKey, publish, settings, entry.event);
			anySucceeded = true;
			// Этап 3 (З3.5) — тот же принцип, что в subs.groupMessage:
			// водяной знак двигается только на подтверждённом успехе.
			ctx.connection?.reportProcessed?.("group-messages", entry.event.created_at);
		} catch (e) {
			if (Date.now() - entry.firstSeenAt < UNDECRYPTED_RETRY_TTL_MS) {
				stillPending.push(entry);
			} else if (e instanceof StaleEpochEnvelopeError) {
				// Старше installedAt, но не «обработано»: commit мог прийти позже.
				// Пока TTL держит событие в буфере. По истечении — не desync:
				// здоровая группа после Welcome не должна краснеть из-за хвоста
				// прежней эпохи. id в processedGroupEvents не пишем, курсор не
				// двигался — повтор с реле ещё возможен.
				traceDelivery("undeliverable", { eventId: entry.event.id, groupIdHex, reason: "stale-epoch" });
				await recordUndeliverableEvent(ownerPubkey, entry.event.id, groupIdHex, "stale-epoch", entry.firstSeenAt, dbKey);
			} else {
				console.warn("retryBufferedGroupMessages: событие окончательно не расшифровано за TTL, отброшено", entry.event.id, e);
				// Этап 73.5 — М6: TTL истёк без единого успеха — это подтверждённая,
				// окончательная потеря (не нормальная буферизация М3) — единственный
				// сигнал, который считается для детекта расхождения группы.
				await recordGroupDecryptFailure(ownerPubkey, groupIdHex, dbKey);
				// Этап 3 (З3.6) — "буфер не должен молча дропать": та же потеря,
				// но теперь ещё и видима в диагностике, не только в console.warn.
				traceDelivery("undeliverable", { eventId: entry.event.id, groupIdHex, reason: "decrypt-ttl" });
				await recordUndeliverableEvent(ownerPubkey, entry.event.id, groupIdHex, "decrypt-ttl", entry.firstSeenAt, dbKey);
			}
		}
	}
	if (stillPending.length > 0) pendingUndecryptedByGroup.set(groupIdHex, stillPending);
	else pendingUndecryptedByGroup.delete(groupIdHex);
	return anySucceeded;
}

// Этап 3 (З3.3, последний пункт) — "по таймеру, пока не истёк TTL": раньше
// единственные триггеры ретрая буфера были реактивные (следующий успешный 445
// той же группы, или теперь acceptWelcome) — если ни одно из этих событий не
// происходит (коммиттер молчит, sibling не подключается), буферная запись
// просто ждала бы TTL молча, ни разу не попытавшись снова, хотя группа могла
// появиться совсем другим путём (например devices.js's реактивная синхронизация).
export async function sweepBufferedGroupMessages(ownerPubkey, privKey, dbKey, publish) {
	if (pendingUndecryptedByGroup.size === 0) return;
	const settings = await loadUiSettings(ownerPubkey, dbKey);
	let activityChanged = false;
	for (const groupIdHex of [...pendingUndecryptedByGroup.keys()]) {
		if (await retryBufferedGroupMessages(groupIdHex, ownerPubkey, privKey, dbKey, publish, settings)) {
			activityChanged = true;
		}
	}
	if (activityChanged) bumpMessagingActivity();
}

// могло зеркалировать полученное сообщение best-effort (DESIGN.md, "Этап 25", раздел 2).
export async function refreshGroupMessageSubscription(ownerPubkey, privKey, dbKey, publish) {
	if (!ctx.connection) return;
	// Мультиустройство (вариант A): отложенные попытки добавить устройство живут
	// таймерами — после смены сеанса (выход/другой аккаунт) они не должны коммитить.
	const sessionEpoch = ctx.session?.token?.();
	const sessionIsLive = () => !ctx.session?.isLive || ctx.session.isLive(sessionEpoch);
	// НАЙДЕНО РЕАЛЬНЫМ ИСПОЛЬЗОВАНИЕМ (не домысел): .toArray() без фильтра подписывал(ся)
	// на #h ГРУПП ВСЕХ локальных аккаунтов на этом устройстве, не только текущего ownerPubkey.
	// Этап 72 — расшифровываем строки (contactPubkey — sensitive, MLS_GROUPS_PLAINTEXT_FIELDS)
	// не только ради groupIds, но и ради contactPubkeys ниже (фильтр живой досинхронизации).
	const groupRows = (await db.table("mlsGroups").where("ownerPubkey").equals(ownerPubkey).toArray()).map((row) =>
		fromEncryptedRow(row, dbKey),
	);
	const groupIds = groupRows.map((row) => row.groupId);
	const contactPubkeys = [...new Set(groupRows.map((row) => row.contactPubkey))];

	// Э-PUSH П3.3 — эта функция вызывается на КАЖДОЕ изменение состава групп
	// (вступление/выход), а ТАКЖЕ безусловно на каждую отправку сообщения
	// (см. комментарий выше). notifyGroupsMayHaveChanged сама дешёво
	// сравнивает список с уже зарегистрированным на мосту и не делает сетевых
	// вызовов, если он не изменился — безопасно звать на каждый чих. ДО
	// раннего return ниже: переход "была хотя бы одна группа -> стало 0"
	// (вышел из последней группы) тоже должен попасть в PUT.
	notifyGroupsMayHaveChanged(ownerPubkey, privKey, dbKey, groupIds);
	notifyWebhookGroupsMayHaveChanged(ownerPubkey, privKey, dbKey, groupIds);

	if (groupIds.length === 0) return;

	ingestGroupMessages = async (events) => {
				const settings = await loadUiSettings(ownerPubkey, dbKey);
				let activityChanged = false; // этап 34, AC-12 — см. giftWrapSubscriber выше
				for (const event of events) {
					// КРИТИЧНО именно здесь (этап 47-довесок-4, найденный пользователем баг
					// "~10 уведомлений на одно сообщение"): sendChatMessageAction (chats.js)
					// БЕЗУСЛОВНО вызывает refreshGroupMessageSubscription на КАЖДУЮ отправку —
					// resubscribe с тем же subId заставляет relay передоставить ВСЮ историю
					// kind 445 по фильтру заново. decryptApplicationMessage (MLS ratchet)
					// толерантен к redelivery в пределах окна (иначе не пережил бы обычную
					// сетевую доставку не по порядку) — без этой проверки КАЖДАЯ такая
					// редоставка старого сообщения проходила бы весь конвейер заново и
					// notify()'ла бы уже виденное сообщение повторно.
					if (!isNewEvent(event.id)) continue;
					// Этап 3 (MESSAGE-DELIVERY-TZ.md, З3.3) — 445 может прийти РАНЬШЕ
					// Welcome (relay не гарантирует порядок между gift-wrap 1059 и kind
					// 445 — тот же класс гонки, что М3 для commit/application внутри
					// ОДНОЙ уже существующей группы, только здесь группы ещё нет вовсе).
					// Раньше receiveGroupMessageEvent тихо возвращала null (chat.js
					// "чужая/неизвестная группа — не наш разговор") — событие терялось
					// НАВСЕГДА, если Welcome ещё в пути: proверка здесь ДО вызова, чтобы
					// не путать это с "уже обработано" (тоже null у chat.js, но не
					// требует буфера) — тот же буфер, что и провал расшифровки (М3).
					const groupIdHex = groupIdOf(event);
					if (groupIdHex && !(await db.table("mlsGroups").get([ownerPubkey, groupIdHex]))) {
						bufferUndecryptedEvent(event);
						traceDelivery("recv.445.nogroup", { eventId: event.id, groupIdHex });
						// Этап 3 (З3.4) — снимаем пометку "виден", а не оставляем её
						// навсегда: группа появится (Welcome ещё в пути) — тот же event.id
						// должен суметь пройти конвейер повторно, когда relay передоставит
						// его после resubscribe на новый groupId (refreshGroupMessageSubscription
						// вызывается заново после acceptWelcome). Раньше isNewEvent держала
						// его "мёртвым" до перезагрузки вкладки — единственный путь
						// восстановления был reload, буфер уже даёт восстановление без него,
						// но снятие пометки на всякий случай не даёт двум механизмам
						// конфликтовать (буфер решит raньше, чем придёт redelivery).
						processedEventIds.delete(event.id);
						continue;
					}
					try {
						await processOneGroupMessageEvent(ownerPubkey, privKey, dbKey, publish, settings, event);
						// Мультиустройство (вариант A): активность в группе — повод выполнить
						// уже просроченное добавление нового устройства (таймер мог не сработать
						// в фоне). Не ждём — не тормозим конвейер входящих.
						flushDueDeviceJoins(ownerPubkey, groupIdHex).catch((err) => console.warn("flushDueDeviceJoins", err));
						activityChanged = true; // этап 27, находка 2 — открытый chat.jsx перечитывает окно
						// Этап 3 (З3.5) — водяной знак ОБРАБОТКИ двигаем ТОЛЬКО здесь, после
						// подтверждённого успеха — не в relay-pool.js на каждый сырой EVENT
						// (см. relay-pool.js reportProcessed). Событие, ушедшее в буфер чуть
						// выше (no-group) или в catch ниже (decrypt fail), НЕ должно поднимать
						// since выше себя — иначе после реконнекта оно не переприехало бы.
						ctx.connection.reportProcessed?.("group-messages", event.created_at);
						// Этап 73.4 — М3: это событие продвинуло локальную эпоху этой группы —
						// шанс, что ранее отложенные (из-за переупорядоченной доставки) теперь
						// расшифруются.
						if (await retryBufferedGroupMessages(groupIdHex, ownerPubkey, privKey, dbKey, publish, settings)) {
							activityChanged = true;
						}
					} catch (e) {
						// Этап 72 — было полностью молчаливо (console.warn отсутствовал вовсе), что
						// маскировало split-brain (DESIGN.md "Этап 72"): расхождение MLS-состояния
						// между устройствами выглядело как "сообщения просто не доходят", без единой
						// зацепки в консоли. console.warn — тот же уровень видимости, что везде в
						// проекте для best-effort сбоев (mirrorBestEffort/syncDeviceMembership и т.п.),
						// не UI-уведомление — не ронять батч по-прежнему обязательно.
						// Этап 73.4 — М3: провал НЕ обязательно означает порчу — событие может
						// зависеть от commit'а, который ещё не пришёл (relay не гарантирует
						// порядок) — буферим для повторной попытки, TTL избавится от неисправимых.
						bufferUndecryptedEvent(event);
						traceDelivery("recv.445.decryptfail", { eventId: event.id, groupIdHex });
						console.warn("refreshGroupMessageSubscription: не удалось обработать входящее сообщение группы", event.id, e);
						// Этап 3 (З3.4) — та же логика, что "no group" выше: неуспешная
						// обработка не должна держать событие "мёртвым" в processedEventIds
						// до перезагрузки вкладки — буфер (retryBufferedGroupMessages) уже
						// берёт на себя повтор, снятие пометки лишь избегает конфликта
						// с возможной redelivery того же event.id по другому пути.
						processedEventIds.delete(event.id);
					}
				}
				if (activityChanged) bumpMessagingActivity();
	};

	if (!ctx.subs.groupMessage) {
		ctx.subs.groupMessage = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: (events) => ingestGroupMessages(events),
		});
		ctx.connection.addMessageHandler(ctx.subs.groupMessage.handleMessage);
	}
	ctx.subs.groupMessage.subscribe("group-messages", [{ "#h": groupIds, kinds: [445], limit: HISTORY_PAGE_SIZE }]);
	scheduleGroupHistoryBackfill(ownerPubkey, groupIds);

	// Этап 72 — живая (не только разово при connect()) досинхронизация устройств:
	// и своих (сиблингов), и устройств КАЖДОГО контакта, с которым уже есть
	// установленный чат (DESIGN.md "Этап 72" — пересмотр сознательно суженного
	// скоупа этапа 25 §1, "если понадобится позже — тривиально"). Переиспользует
	// ТЕ ЖЕ точки вызова, что group-messages выше (пересчитывается на каждый
	// refreshGroupMessageSubscription — после ensureChatEstablished/acceptWelcome/
	// connect()), не заводит новых точек по UI.
	if (!ctx.subs.deviceAnnounce) {
		ctx.subs.deviceAnnounce = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: async (events) => {
				for (const event of events) {
					if (!isNewEvent(event.id)) continue;
					try {
						const deviceTag = event.tags.find((t) => t[0] === "device");
						if (!deviceTag) continue; // легаси/чужеродное — не наш протокол
						await handleDeviceAnnounce(ownerPubkey, privKey, dbKey, publish, event.pubkey, deviceTag[1], decodeBase64(event.content), { createdAt: event.created_at, tags: event.tags, isLive: sessionIsLive });
						if (event.pubkey !== ownerPubkey) await notePeerActivity(ownerPubkey, event.pubkey, event.created_at);
						releaseEventCursor(ctx.connection, "device-announces", event.id);
					} catch (e) {
						console.warn("subs.deviceAnnounce: не удалось обработать анонс устройства", event.id, e);
						unclaimEvent(processedEventIds, ctx.connection, "device-announces", event);
					}
				}
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.deviceAnnounce.handleMessage);
	}
	ctx.subs.deviceAnnounce.subscribe("device-announces", [{ authors: [ownerPubkey, ...contactPubkeys], kinds: [443] }]);
}
