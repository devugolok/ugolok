// «Сторож входа» для событий подписок: отсев повторов по event.id, буферы «пришло рано»
// (группы и каналы, с TTL) и очередь повторов по топику канала. Вынесено из transport.js без
// изменений (transport-decomposition.md, шаг 2); сброс — в teardown() сеанса.

// НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ (этап 47-довесок-4) — "~10 уведомлений на ОДНО сообщение".
// Корень: refreshGroupMessageSubscription/refreshChannelContentSubscription/
// refreshChannelGrantSubscription — ПОСТОЯННЫЕ подписчики (singleton), но subscribe()
// вызывается БЕЗУСЛОВНО на каждый триггер (новое сообщение, новый грант, новый
// подписчик канала — см. chats.js "идемпотентна — дешевле, чем проверять") — REQ с
// тем же subId ЗАСТАВЛЯЕТ relay передоставить ВСЮ историю, матчащую фильтр (обычное
// поведение NIP-01, не протокольный баг). receivePost/receiveComment/
// receiveChannelMessage/receiveGroupMessageEvent возвращают truthy на "успешно
// расшифровано+авторизовано", а НЕ на "это действительно новое" — redelivery старого
// события проходит ВЕСЬ конвейер заново, notify() срабатывает повторно на уже
// виденный контент. Хуже: channelGrantSubscriber на каждый (передоставленный!) грант
// сам вызывает refreshChannelContentSubscription — мультипликативный каскад (N
// грантов × M событий контента). Дедуп по event.id — ОДИН раз, на входе КАЖДОГО
// onBatch, а не патч в каждой receiveX (та же логика в 5 разных местах была бы
// хрупкой). In-memory, сбрасывается на teardown() — не переживает reload/переподключение
// (не нужно: слот открывается заново, начинать с чистого листа — правильно).
export const processedEventIds = new Set();

export function isNewEvent(eventId) {
	if (processedEventIds.has(eventId)) return false;
	processedEventIds.add(eventId);
	return true;
}

// Этап 73.4 — М3: relay не гарантирует порядок доставки — kind:445,
// продвигающий эпоху (commit), может прийти ПОСЛЕ события, которое от неё
// зависит. Провал расшифровки в этом случае — признак "рано", не порчи;
// НЕ пытаемся отличить его от НАВСЕГДА неисправимого провала (М1/М2-класс,
// "invalid MAC" от независимой ветки даёт ТУ ЖЕ ошибку — эмпирически
// подтверждено в 73.3) — просто буферим ЛЮБОЙ провал, TTL сам избавится от
// неисправимых. In-memory, тот же принцип, что processedEventIds выше.
export const pendingUndecryptedByGroup = new Map(); // groupIdHex -> Array<{event, firstSeenAt}>

export const UNDECRYPTED_RETRY_TTL_MS = 5 * 60 * 1000;

export function groupIdOf(event) {
	return event.tags.find((t) => t[0] === "h")?.[1];
}

export function bufferUndecryptedEvent(event) {
	const groupIdHex = groupIdOf(event);
	if (!groupIdHex) return;
	const list = pendingUndecryptedByGroup.get(groupIdHex) ?? [];
	list.push({ event, firstSeenAt: Date.now() });
	pendingUndecryptedByGroup.set(groupIdHex, list);
}

// Этап 74 — то же М3-расширение на контент каналов (kind 30060/30054/30061/30062/
// 30063, DESIGN.md/CONTRACTS.md "Этап 74"): grant (kind 30053, отдельная подписка
// #p:[я]) и контент (эта же #h-топик подписка) могут прийти в любом порядке — throw
// ChannelContentNotReadyError из receive*-функций (channel-content-errors.js)
// СПЕЦИФИЧНО сигналит "рано, не порча" (в отличие от group-веток выше — там ЛЮБОЙ
// провал буферится, здесь буферится ТОЛЬКО этот класс, остальное — прежний тихий
// discard). Ключ карты — channelTopic (тег `h`, общий routing-ключ для ВСЕХ 5 кинДов
// одного канала, тот же приём, что groupIdHex у group-веток).
export const pendingUndecryptedByChannel = new Map(); // channelTopicHex -> Array<{event, firstSeenAt}>

export const CHANNEL_CONTENT_RETRY_TTL_MS = 5 * 60 * 1000;

export function channelTopicOf(event) {
	return event.tags.find((t) => t[0] === "h")?.[1];
}

export function bufferUndecryptedChannelEvent(event) {
	const channelTopicHex = channelTopicOf(event);
	if (!channelTopicHex) return;
	const list = pendingUndecryptedByChannel.get(channelTopicHex) ?? [];
	list.push({ event, firstSeenAt: Date.now() });
	pendingUndecryptedByChannel.set(channelTopicHex, list);
}

// Этап 74 — найдено живой проверкой (шторм дублирующихся push-уведомлений на
// один комментарий/сообщение чата после revoke->re-add): retryBufferedChannelContentEvents
// (ниже) вызывается из ДВУХ независимых подписок — refreshChannelContentSubscription
// (после каждого успешного контент-события) и refreshChannelGrantSubscription
// (после нового гранта) — их flush() сериализован per-subId (subscriber.js), но
// РАЗНЫЕ subId друг друга не блокируют. Если оба вызова для ОДНОГО channelTopicHex
// пересекаются по времени (типичный случай сразу после re-add: грант и бэклог
// контента приходят почти одновременно), оба читают ОДИН И ТОТ ЖЕ снимок буфера
// ДО того, как любой успевает записать его обратно — оба применяют одни и те же
// буферизованные события, каждое генерирует свой notifyAndLog (receiveComment/
// receiveChannelMessage, в отличие от receivePost, не идемпотентны к повторному
// event.id — отдельного LWW-гейта на них нет). Серилизуем per-channelTopicHex,
// тот же приём, что withGroupLock/subscriber.js's serializedPerSubId.
export const channelRetryChains = new Map(); // channelTopicHex -> promise (хвост цепочки)

export function serializedPerChannelTopic(channelTopicHex, fn) {
	const previous = channelRetryChains.get(channelTopicHex) ?? Promise.resolve();
	const next = previous.then(fn, fn);
	// Цепочка продолжается независимо от исхода — ошибка одного retry не должна
	// дедлочить очередь следующих (тот же принцип, что mls-lock.js/subscriber.js).
	channelRetryChains.set(
		channelTopicHex,
		next.then(
			() => {},
			() => {},
		),
	);
	return next;
}
