import { db } from "../../core/store/database.js";
import { sign } from "../../core/crypto/sign.js";
import { wrap as nip59Wrap } from "../../core/crypto/nip59.js";
import { encryptChannelKeyGrant } from "../../core/crypto/channel-key.js";
import { buildAllowlistEvent } from "../../core/crypto/comment-allowlist.js";
import { deriveMasterSecret, opaqueDTag } from "../../core/crypto/derivation.js";
import { toEncryptedRow, fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { COMMENT_ALLOWLISTS_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";
import { DomainError } from "../errors.js";

// Новый rumor kind (gift-wrap, kind 1059) — по прямому прецеденту CONTACT_REQUEST_KIND
// (3001, contacts/requests.js): не публичный, владелец узнаёт запросившего через unwrap.
export const CHANNEL_SUBSCRIBE_REQUEST_KIND = 3002;

// «Отписаться» — симметричный приватный сигнал владельцу (3013 свободен: 3011 —
// файлы, 3012 — chat-open). Подписка теперь ЛОКАЛЬНОЕ решение подписчика, а не
// выдача прав владельцем: сигналы 3002/3013 нужны владельцу только чтобы вести
// список подписчиков (счётчик «сколько меня читают») — права писать от них не зависят.
export const CHANNEL_UNSUBSCRIBE_REQUEST_KIND = 3013;

// Этап 74 — найдено живой проверкой (CONTRACTS.md/DESIGN.md "Этап 74"): отзыв VIEW
// (revokeViewFromMember, channel-visibility.js) сознательно НЕ публикует объявление
// (не бан — человек просто вышел из группы, см. её же комментарий) — но это означало,
// что отозванный НИКОГДА не узнавал об этом: локальная строка channels оставалась
// навсегда с устаревшими данными, канал не исчезал из "Доступные". ПРИВАТНЫЙ
// (gift-wrap, НЕ публичный под #h) сигнал — тот же уровень приватности, что
// CONTACT_REJECTED_KIND/ACQUAINT_CANCELLED_KIND, адресован НЕПОСРЕДСТВЕННО
// отозванному, невидим остальным участникам группы/канала.
export const CHANNEL_UNVIEW_KIND = 3007;

// Этап 74 — найдено живой проверкой (второй заход, "канал вернулся, но пуст"):
// посты владельца переиздаются под новой версией ключа при ротации
// (revokeViewFromMember -> post.js's republishAllPostsUnderCurrentKey), но
// КОММЕНТАРИИ переиздать нельзя (подписаны авторами, не владельцем — владелец
// физически не может переподписать чужим приватным ключом). Читатель,
// получающий VIEW под версией > 1 (канал УЖЕ пережил хотя бы одну ротацию —
// не важно, был ли отозван именно ОН, история до ротации в любом случае
// недоступна ЛЮБОМУ новому/повторному читателю), должен явно узнать об этом,
// а не тихо видеть пустые посты без комментариев. Приватный (gift-wrap) сигнал,
// тот же уровень, что CHANNEL_UNVIEW_KIND — информационный, не про доступ.
export const CHANNEL_OLD_HISTORY_UNAVAILABLE_KIND = 3009;

async function requirePublishOk(publish, event) {
	const result = await publish(event);
	if (!result.ok) {
		if (result.reason) throw new Error(result.reason);
		throw new DomainError("relay отклонил публикацию", "errors.relayRejected");
	}
}

export function buildSubscribeRequestRumor(channelId) {
	return { kind: CHANNEL_SUBSCRIBE_REQUEST_KIND, content: "", tags: [["channel_id", channelId]], created_at: Math.floor(Date.now() / 1000) };
}

export async function sendSubscribeRequest(requesterPrivKey, ownerPubkey, channelId, publish) {
	const giftWrap = nip59Wrap(buildSubscribeRequestRumor(channelId), requesterPrivKey, ownerPubkey);
	await requirePublishOk(publish, giftWrap);
}

export function buildUnsubscribeRequestRumor(channelId) {
	return { kind: CHANNEL_UNSUBSCRIBE_REQUEST_KIND, content: "", tags: [["channel_id", channelId]], created_at: Math.floor(Date.now() / 1000) };
}

export async function sendUnsubscribeRequest(requesterPrivKey, ownerPubkey, channelId, publish) {
	const giftWrap = nip59Wrap(buildUnsubscribeRequestRumor(channelId), requesterPrivKey, ownerPubkey);
	await requirePublishOk(publish, giftWrap);
}

// Получатель узнаёт канал по channelId из своей локальной строки
// (composite-ключ [ownerPubkey+channelId]). Приватность обеспечивает
// nip59Wrap целиком — второе шифрование содержимого не нужно (в отличие от
// CHANNEL_BAN_KIND, который идёт ПУБЛИЧНО под #h и поэтому нуждается в
// channelKey-шифровании поверх).
// revokedThrough — последняя версия ключа, которая этому человеку больше не
// действительна. Грант с версией больше неё (вернули в группу) отзыв не отменяет.
export function buildChannelUnviewRumor(channelId, revokedThrough) {
	return { kind: CHANNEL_UNVIEW_KIND, content: JSON.stringify({ channelId, revokedThrough }), tags: [], created_at: Math.floor(Date.now() / 1000) };
}

// channelId — та же схема, что buildChannelUnviewRumor выше (получатель узнаёт
// "какой канал" из своей же локальной строки, ownerPubkey не сериализуется).
export function buildChannelOldHistoryUnavailableRumor(channelId) {
	return { kind: CHANNEL_OLD_HISTORY_UNAVAILABLE_KIND, content: JSON.stringify({ channelId }), tags: [], created_at: Math.floor(Date.now() / 1000) };
}

// channel: {channelId, channelTopic (hex), channelKey (hex)}. F-CH-04 — kind 30053,
// тег #p для маршрутизации к конкретному читателю.
//
// НАЙДЕНО ЖИВЫМ E2E (этап 32, не домысел): исходная реализация (этап 30) публиковала
// kind 30053 БЕЗ d-тега вовсе — NIP-01 трактует отсутствующий d как d="" для
// parameterized-replaceable кинда (30000-39999). Раздача VIEW ВТОРОМУ читателю того
// же канала (тот же kind+pubkey+d="") заменяла на relay грант ПЕРВОГО читателя —
// он навсегда терял VIEW при следующей выборке по `#p`. TECH.md §4.8 буквально
// специфицирует d-tag = HMAC(masterSecret, "30053:" + channelId + readerPubkey +
// keyVersion) — контракт этапа 30 (CONTRACTS.md) этот d-tag просто не перенёс в
// реализацию, комментарий там ошибочно называл это "идемпотентностью" ("повторная
// публикация того же гранта безвредна"), не заметив, что РАЗНЫЕ читатели с ПУСТЫМ
// d-tag коллизируют друг с другом на relay, а не только сами с собой.
export async function sendViewGrant(ownerPubkey, ownerPrivKey, channel, readerPubkey, keyVersion, publish) {
	const content = encryptChannelKeyGrant(channel.channelId, channel.channelTopic, channel.channelKey, keyVersion, ownerPrivKey, readerPubkey);
	const masterSecret = deriveMasterSecret(ownerPrivKey);
	const dTag = opaqueDTag(masterSecret, 30053, `${channel.channelId}:${readerPubkey}:${keyVersion}`);
	const event = sign(
		{ kind: 30053, content, tags: [["d", dTag], ["p", readerPubkey]], created_at: Math.floor(Date.now() / 1000) },
		ownerPrivKey,
	);
	await requirePublishOk(publish, event);
}

// Владелец обрабатывает входящий запрос на подписку (VIEW уже есть у requesterPubkey —
// group-видимость была решением при создании канала; здесь только выдача COMMENT).
// F-CH-05: НЕ ротирует channelKey (та же версия) — только новый allowlist той же эпохи.
// Идемпотентно: requesterPubkey уже в списке -> no-op, не публикует лишний kind 30054.
// Этап 74 — найдено живой проверкой (CONTRACTS.md/DESIGN.md "Этап 74"): комментарий
// выше ВСЕГДА предполагал "VIEW уже есть у requesterPubkey", но НИКОГДА это не
// проверял — читатель, лишённый видимости (не входит ни в одну привязанную группу
// вовсе), мог получить COMMENT-доступ через "Подписаться". Явная проверка
// channelReaders закрывает дыру в контроле доступа.
export async function handleIncomingSubscribeRequest(ownerPubkey, ownerPrivKey, dbKey, channelId, requesterPubkey, publish) {
	const channelRow = await db.table("channels").get([ownerPubkey, channelId]);
	if (!channelRow) return; // не наш канал — defensive, не должно происходить в норме

	const readerRow = await db.table("channelReaders").get([ownerPubkey, channelId, requesterPubkey]);
	if (!readerRow) return; // без VIEW нет права запрашивать COMMENT — тихий отказ, не раскрываем причину

	const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([ownerPubkey, channelId]), dbKey);
	const version = meta.currentVersion;
	const keyRow = fromEncryptedRow(await db.table("channelKeys").get([ownerPubkey, channelId, version]), dbKey);
	const allowlistRowRaw = await db.table("commentAllowlists").get([ownerPubkey, channelId, version]);
	const allowlistRow = fromEncryptedRow(allowlistRowRaw, dbKey);
	const currentAuthors = allowlistRow ? allowlistRow.allowedAuthors : [];
	if (currentAuthors.includes(requesterPubkey)) return;

	const newAuthors = [...currentAuthors, requesterPubkey];
	const masterSecret = deriveMasterSecret(ownerPrivKey);
	const event = buildAllowlistEvent(channelId, channelRow.channelTopic, version, newAuthors, keyRow.channelKey, ownerPrivKey, masterSecret);
	await requirePublishOk(publish, event);
	await db.table("commentAllowlists").put(
		toEncryptedRow({ ownerPubkey, channelId, keyVersion: version, allowedAuthors: newAuthors }, COMMENT_ALLOWLISTS_PLAINTEXT_FIELDS, dbKey),
	);
}

// Владелец учитывает отписку: убирает requesterPubkey из списка подписчиков (тот же
// allowlist той же эпохи ключа, без ротации). Идемпотентно: человека и так нет в
// списке -> no-op, лишнее событие не публикуется. Права писать от списка НЕ зависят
// (их определяет владение ключом канала), поэтому отписанный остаётся читателем и
// может подписаться снова в любой момент.
export async function handleIncomingUnsubscribeRequest(ownerPubkey, ownerPrivKey, dbKey, channelId, requesterPubkey, publish) {
	const channelRow = await db.table("channels").get([ownerPubkey, channelId]);
	if (!channelRow) return;

	const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([ownerPubkey, channelId]), dbKey);
	if (!meta) return;
	const version = meta.currentVersion;
	const allowlistRow = fromEncryptedRow(await db.table("commentAllowlists").get([ownerPubkey, channelId, version]), dbKey);
	const currentAuthors = allowlistRow ? allowlistRow.allowedAuthors : [];
	if (!currentAuthors.includes(requesterPubkey)) return;

	const keyRow = fromEncryptedRow(await db.table("channelKeys").get([ownerPubkey, channelId, version]), dbKey);
	const newAuthors = currentAuthors.filter((p) => p !== requesterPubkey);
	const masterSecret = deriveMasterSecret(ownerPrivKey);
	const event = buildAllowlistEvent(channelId, channelRow.channelTopic, version, newAuthors, keyRow.channelKey, ownerPrivKey, masterSecret);
	await requirePublishOk(publish, event);
	await db.table("commentAllowlists").put(
		toEncryptedRow({ ownerPubkey, channelId, keyVersion: version, allowedAuthors: newAuthors }, COMMENT_ALLOWLISTS_PLAINTEXT_FIELDS, dbKey),
	);
}
