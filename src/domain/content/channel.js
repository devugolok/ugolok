import { db } from "../../core/store/database.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sign } from "../../core/crypto/sign.js";
import {
	generateChannelKey,
	generateChannelTopic,
	encryptChannelContent,
	decryptChannelContent,
	decryptChannelKeyGrant,
} from "../../core/crypto/channel-key.js";
import { parseAndVerifyAllowlist } from "../../core/crypto/comment-allowlist.js";
import { sendViewGrant, sendSubscribeRequest, sendUnsubscribeRequest } from "./channel-access.js";
import { publishChannelVisibilitySync, accessBeatsChannelRevocation, channelViewRevocation, dropKeysCoveredByChannelRevocation } from "./channel-visibility.js";
import { buildAddressableDeletionEvent } from "../events/handlers.js";
import { deleteChannelLocally } from "./moderation.js";
import { toEncryptedRow, fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { CHANNEL_KEYS_PLAINTEXT_FIELDS, COMMENT_ALLOWLISTS_PLAINTEXT_FIELDS, CHANNELS_PLAINTEXT_FIELDS, CHANNEL_KEY_META_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";
import { isNewerVersion } from "../../core/sync/lww.js";
import { ChannelContentNotReadyError } from "./channel-content-errors.js";
import { DomainError } from "../errors.js";

async function requirePublishOk(publish, event) {
	const result = await publish(event);
	if (!result.ok) {
		if (result.reason) throw new Error(result.reason);
		throw new DomainError("relay отклонил публикацию", "errors.relayRejected");
	}
}

export async function createChannel(ownerPubkey, ownerPrivKey, dbKey, { name, description, rules, avatarDescriptor, allowChatAttachments = true }, groupIds, publish, options = {}) {
	// Явный id — только для канала, который все клиенты острова должны узнать
	// без предварительной рассылки (NAY-109). Обычное создание по-прежнему
	// берёт случайный UUID.
	const channelId = options.channelId ?? crypto.randomUUID();
	if (typeof channelId !== "string" || channelId.length < 8 || channelId.length > 80) {
		throw new Error("createChannel: channelId некорректен");
	}
	const channelKeyHex = bytesToHex(generateChannelKey());
	const channelTopicHex = bytesToHex(generateChannelTopic());
	const version = 1;

	const metaContent = encryptChannelContent(
		JSON.stringify({ name, description, rules, avatar: avatarDescriptor ?? null, allowChatAttachments }),
		channelKeyHex,
		version,
	);
	// d-tag = channelId буквально (TECH.md §4.8: kind 30060 "не несёт privacy-чувствительных
	// связок", opaque HMAC не нужен, в отличие от 30053/30054).
	const metaEvent = sign(
		{
			kind: 30060,
			content: metaContent,
			tags: [
				["d", channelId],
				// Найдено живым прогоном против strfry: NIP-12 индексирует только
				// однобуквенные теги — многобуквенный "channel" relay отклоняет запросом
				// как "unindexed tag filter". `h` — тот же routing-принцип, что уже даёт
				// MLS-группам kind 445 (см. transport.js, refreshChannelContentSubscription).
				["h", channelTopicHex],
			],
			created_at: Math.floor(Date.now() / 1000),
		},
		ownerPrivKey,
	);
	await requirePublishOk(publish, metaEvent);

	await db.table("channels").put(
		toEncryptedRow(
			{
				ownerPubkey,
				id: channelId,
				creatorPubkey: ownerPubkey,
				name,
				description,
				rules,
				avatar: avatarDescriptor ?? null,
				allowChatAttachments,
				channelTopic: channelTopicHex,
				role: "owner",
				createdAt: Math.floor(Date.now() / 1000),
				updatedAt: Math.floor(Date.now() / 1000),
			},
			CHANNELS_PLAINTEXT_FIELDS,
			dbKey,
		),
	);
	await db.table("channelKeys").put(toEncryptedRow({ ownerPubkey, channelId, keyVersion: version, channelKey: channelKeyHex }, CHANNEL_KEYS_PLAINTEXT_FIELDS, dbKey));
	await db.table("channelKeyMeta").put(toEncryptedRow({ ownerPubkey, channelId, currentVersion: version }, CHANNEL_KEY_META_PLAINTEXT_FIELDS, dbKey));

	// Группы -> pubkeys, объединение с дедупликацией (Set). Пустой groupIds -> пустой Set
	// -> ни одного гранта -> канал остаётся сугубо локальным "заметочником" (буквально по ТЗ).
	const readerPubkeys = new Set();
	for (const groupId of groupIds) {
		const members = await db.table("groupMembers").where("groupId").equals(groupId).toArray();
		for (const m of members) readerPubkeys.add(m.pubkey);
	}
	// Этап 55 — владелец ВСЕГДА получает self-грант (независимо от groupIds), иначе
	// другие устройства той же личности (тот же privKey) не смогут расшифровать
	// даже собственный канал — второе устройство получает kind 30060 с relay, но
	// channelKey нигде для него не эскроуирован.
	readerPubkeys.add(ownerPubkey);
	const channel = { channelId, channelTopic: channelTopicHex, channelKey: channelKeyHex };
	for (const readerPubkey of readerPubkeys) {
		await sendViewGrant(ownerPubkey, ownerPrivKey, channel, readerPubkey, version, publish);
		// Этап 33 — аддитивная правка контракта этапа 30 (DESIGN.md, "Этап 33", найденный
		// пробел): владелец нигде не хранил список реальных получателей VIEW, без чего
		// banMember не смог бы переиздать ротированный ключ ОСТАВШИМСЯ читателям.
		await db.table("channelReaders").put({ ownerPubkey, channelId, readerPubkey });
	}

	for (const groupId of groupIds) {
		await db.table("channelVisibilityGroups").put({ ownerPubkey, channelId, groupId });
	}
	// Этап 74 — найдено живой проверкой: channelVisibilityGroups раньше не
	// синхронизировалась к sibling-устройствам владельца вовсе — публикуем
	// начальный набор той же self-sync точкой, что addVisibilityGroup/
	// removeVisibilityGroup (channel-visibility.js). Безусловно (даже при пустом
	// groupIds) — sibling обязан узнать "видимости пока нет", не только "уже есть".
	await publishChannelVisibilitySync(ownerPubkey, ownerPrivKey, dbKey, channelId, publish);

	return { channelId };
}

export async function listOwnedChannels(ownerPubkey, dbKey) {
	const rows = await db.table("channels").where("ownerPubkey").equals(ownerPubkey).toArray();
	return rows.filter((r) => r.role === "owner").map((r) => fromEncryptedRow(r, dbKey));
}

// CONTRACTS.md §DISCOVERY-REDESIGN, D9 — число ЧУЖИХ читателей канала для
// экрана "Знакомства": минус self-грант владельца (createChannel добавляет
// его ВСЕГДА, независимо от groupIds, см. выше "Этап 55"). Составной индекс
// [ownerPubkey+channelId] уже существует (database.js, этап 33) — миграция
// не нужна.
export async function countChannelReaders(ownerPubkey, channelId) {
	const count = await db.table("channelReaders")
		.where("[ownerPubkey+channelId]").equals([ownerPubkey, channelId]).count();
	return Math.max(0, count - 1);
}

// Число подписчиков канала. Источник — allowlist ТЕКУЩЕЙ версии ключа:
// владелец ведёт его по 3002/3013 и рассылает (30054) всем, у кого есть ключ,
// т.е. ровно тем, кто вообще видит канал. Поэтому показываем всем им (шапка
// канала, все три списка) — данные у них и так есть. Создатель не считается.
// null — «ещё не знаем» (allowlist до читателя не дошёл): не рисуем 0, которого нет.
export async function countChannelSubscribers(ownerPubkey, dbKey, channelId) {
	const channelRow = await db.table("channels").get([ownerPubkey, channelId]);
	if (!channelRow) return null;
	const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([ownerPubkey, channelId]), dbKey);
	if (!meta) return null;
	const row = fromEncryptedRow(await db.table("commentAllowlists").get([ownerPubkey, channelId, meta.currentVersion]), dbKey);
	if (!row) return channelRow.role === "owner" ? 0 : null;
	return subscriberCountFrom(row.allowedAuthors, channelRow.creatorPubkey ?? ownerPubkey);
}

export async function countSubscribersForChannels(ownerPubkey, dbKey, channelIds) {
	const out = {};
	for (const id of channelIds) {
		try {
			out[id] = await countChannelSubscribers(ownerPubkey, dbKey, id);
		} catch {
			out[id] = null;
		}
	}
	return out;
}

export function subscriberCountFrom(allowedAuthors, ownerPubkey) {
	if (!Array.isArray(allowedAuthors)) return 0;
	return new Set(allowedAuthors.filter((p) => typeof p === "string" && p && p !== ownerPubkey)).size;
}

export async function listSubscribedChannels(ownerPubkey, dbKey) {
	const rows = await db.table("channels").where("ownerPubkey").equals(ownerPubkey).toArray();
	return rows.filter((r) => r.role === "subscriber").map((r) => fromEncryptedRow(r, dbKey));
}

export async function listAvailableChannels(ownerPubkey, dbKey) {
	const rows = await db.table("channels").where("ownerPubkey").equals(ownerPubkey).toArray();
	return rows.filter((r) => r.role === "available").map((r) => fromEncryptedRow(r, dbKey));
}

// kind 30053 — decryptChannelKeyGrant БРОСАЕТ на "не мой грант" (NIP-44 AEAD-проверка
// проваливается для чужого получателя) — вызывающий код (transport.js, этап 30 wiring)
// обязан перехватывать per-event, тот же принцип, что везде в диспетчере.
export async function receiveChannelKeyGrant(ownerPubkey, readerPrivKey, dbKey, channelOwnerPubkey, event) {
	const grant = decryptChannelKeyGrant(event.content, readerPrivKey, channelOwnerPubkey);
	// НАЙДено ЖИВЫМ АДВЕРСАРНЫМ ТЕСТОМ (этап 33) — версия теперь идёт В ПЕЙЛОАДЕ гранта
	// (channel-key.js, encryptChannelKeyGrant), а не хардкодится: захардкоженная "1" молча
	// затирала уже сохранённый v_old тем же номером версии при ротации ключа (banMember),
	// ломая исторический доступ читателя. currentVersion — максимум из уже известного и
	// пришедшего (защита от переупорядоченной доставки: старый грант, пришедший ПОСЛЕ
	// нового, не должен откатывать текущую версию назад).
	const version = grant.version;
	const grantCreatedAt = Number.isInteger(event?.created_at) ? event.created_at : 0;
	// Отзыв (слух 3007) помнит версию, до которой доступ снят. Старый грант с relay
	// при перезапуске не должен ни вернуть канал, ни снова открыть комментарии до ротации.
	if (Number.isInteger(version) && version >= 1) {
		const rev = await channelViewRevocation(ownerPubkey, channelOwnerPubkey, grant.channelId);
		if (!accessBeatsChannelRevocation(rev, version, grantCreatedAt)) return null;
	}
	await db.table("channelKeys").put(toEncryptedRow({ ownerPubkey, channelId: grant.channelId, keyVersion: version, channelKey: grant.channelKey, grantCreatedAt }, CHANNEL_KEYS_PLAINTEXT_FIELDS, dbKey));
	const existingMeta = fromEncryptedRow(await db.table("channelKeyMeta").get([ownerPubkey, grant.channelId]), dbKey);
	const prevVersion = existingMeta?.currentVersion ?? 0;
	const currentVersion = Math.max(prevVersion, version);
	const nextGrantAt = version > prevVersion ? grantCreatedAt : Math.max(existingMeta?.grantCreatedAt ?? 0, version === prevVersion ? grantCreatedAt : 0);
	await db.table("channelKeyMeta").put(toEncryptedRow({ ownerPubkey, channelId: grant.channelId, currentVersion, grantCreatedAt: nextGrantAt }, CHANNEL_KEY_META_PLAINTEXT_FIELDS, dbKey));

	// Этап 55 — грант от САМОГО СЕБЕ (channelOwnerPubkey === ownerPubkey) значит канал
	// МОЙ (другое устройство той же личности) -> role: "owner", не "available", как
	// для обычного гранта от чужого владельца.
	const role = channelOwnerPubkey === ownerPubkey ? "owner" : "available";
	const existing = await db.table("channels").get([ownerPubkey, grant.channelId]);
	if (!existing) {
		await db.table("channels").put(
			toEncryptedRow(
				{
					ownerPubkey,
					id: grant.channelId,
					creatorPubkey: channelOwnerPubkey,
					name: "",
					description: "",
					rules: "",
					avatar: null,
					allowChatAttachments: true,
					channelTopic: grant.channelTopic,
					role,
					createdAt: Math.floor(Date.now() / 1000),
					updatedAt: Math.floor(Date.now() / 1000),
				},
				CHANNELS_PLAINTEXT_FIELDS,
				dbKey,
			),
		);
	}
	// Отзыв мог прийти, пока мы писали грант. Если пол теперь закрывает эту версию —
	// канал не оставляем. Если закрыта только более старая версия ключа — стираем её.
	if (Number.isInteger(version) && version >= 1) {
		const revAfter = await channelViewRevocation(ownerPubkey, channelOwnerPubkey, grant.channelId);
		if (!accessBeatsChannelRevocation(revAfter, currentVersion, nextGrantAt)) {
			await deleteChannelLocally(ownerPubkey, dbKey, grant.channelId);
			return null;
		}
		await dropKeysCoveredByChannelRevocation(ownerPubkey, dbKey, grant.channelId, revAfter);
	}
	// Этап 74 — аддитивный возврат (раньше void): transport.js использует channelTopic,
	// чтобы после успешного гранта повторить события контента этого канала, отложенные
	// в буфере ChannelContentNotReadyError (М3-класс, см. channel-content-errors.js) —
	// без этого grant и разблокированный им контент не были бы связаны на стороне вызова.
	return { channelId: grant.channelId, channelTopic: grant.channelTopic };
}

// kind 30060 — обновляет локальные метаданные (имя/описание/правила/аватар). Неизвестный
// канал (нет VIEW ещё) ИЛИ неизвестная эпоха -> тихий no-op (рутинный случай в потоке
// relay-broadcast, не ошибка).
export async function receiveChannelMetadata(ownerPubkey, dbKey, event) {
	const dTag = event.tags.find((t) => t[0] === "d");
	if (!dTag) return;
	const channelId = dTag[1];

	// Этап 74 — найдено живой проверкой (revoke -> re-grant той же группы видимости):
	// unview-уведомление (gift-wrap подписка) и это событие (#h-топик подписка) —
	// ДВЕ независимые подписки, порядок между ними не гарантирован. Если unview
	// применяется ПЕРВЫМ (deleteChannelLocally стирает эту строку), republish
	// метаданных, пришедший СРАЗУ ПОСЛЕ, находит "неизвестный канал" и раньше
	// НАВСЕГДА терялся (silent no-op + permanent isNewEvent dedup) — при повторной
	// выдаче VIEW создавался пустой stub, никогда не заполнявшийся. throw делает
	// это ретраебельным: тот же буфер/retry (М3-класс), что уже покрывает "версия
	// ключа не готова" — сработает, когда receiveChannelKeyGrant создаст строку
	// заново (тот же trigger point, transport.js).
	const existing = await db.table("channels").get([ownerPubkey, channelId]);
	if (!existing) throw new ChannelContentNotReadyError();
	// Этап 74 — Часть C, C-2 (RC-подобный класс, CONTRACTS.md/DESIGN.md "Этап 74"):
	// 30060 replaceable — старая версия, доставленная ПОСЛЕ новой (resubscribe-
	// backlog/второй relay), не должна откатывать name/description/rules.
	// updatedAt/lastEventId — уже применённая версия, existing плоские поля plaintext.
	if (!isNewerVersion({ createdAt: event.created_at, id: event.id }, { createdAt: existing.updatedAt, id: existing.lastEventId })) {
		return;
	}
	// Этап 74 — найдено живой проверкой (CONTRACTS.md/DESIGN.md "Этап 74"): не
	// silent no-op, а throw — grant (kind 30053) и это событие (#h-топик) идут
	// РАЗНЫМИ подписками, relay не гарантирует порядок между ними. Отсутствие
	// нужной версии ключа ЗДЕСЬ — "ещё не готово", не "не моё"/"устарело" —
	// вызывающий код (transport.js) буферизует и повторит после следующего
	// успешно применённого гранта/события этого канала (тот же приём, что М3).
	const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([ownerPubkey, channelId]), dbKey);
	if (!meta) throw new ChannelContentNotReadyError();
	const keyRowRaw = await db.table("channelKeys").get([ownerPubkey, channelId, meta.currentVersion]);
	if (!keyRowRaw) throw new ChannelContentNotReadyError();
	const keyRow = fromEncryptedRow(keyRowRaw, dbKey);

	const plaintext = decryptChannelContent(event.content, { [meta.currentVersion]: keyRow.channelKey });
	if (plaintext === null) throw new ChannelContentNotReadyError();
	const parsed = JSON.parse(plaintext);
	// name/description/rules/avatar — sensitive поля (CONTRACTS.md, Tier 1): decrypt-
	// merge-encrypt через put(), не partial .update() (та же находка, что messages/posts).
	const merged = {
		...fromEncryptedRow(existing, dbKey),
		name: parsed.name,
		description: parsed.description,
		rules: parsed.rules,
		avatar: parsed.avatar,
		allowChatAttachments: parsed.allowChatAttachments ?? true,
		// event.created_at (не Date.now() читателя) — одна и та же дата
		// "последнего обновления" у владельца и у ВСЕХ читателей одного
		// и того же republish, а не момент локальной обработки события.
		updatedAt: event.created_at,
		lastEventId: event.id,
	};
	await db.table("channels").put(toEncryptedRow(merged, CHANNELS_PLAINTEXT_FIELDS, dbKey));
}

// Этап 50-довесок-2 (найдено пользователем: канал нельзя было отредактировать
// после создания) — kind 30060 уже parameterized-replaceable (тот же d-tag =
// channelId, NIP-01), поэтому republish с новым содержимым обновляет канал у
// ВСЕХ читателей через уже существующий приёмный пайплайн (receiveChannelMetadata
// выше, transport.js подписан на этот topic+kind для собственных каналов тоже) —
// новой подписки/kind не требуется. Частичное обновление: непереданные (undefined)
// поля сохраняют текущее значение, а не затираются. Локальная строка обновляется
// СРАЗУ (тот же decrypt-merge-encrypt приём, что receiveChannelMetadata) — владелец
// не ждёт собственное relay-эхо для своего же UI.
export async function editChannel(ownerPubkey, ownerPrivKey, dbKey, channelId, { name, description, rules, avatarDescriptor, allowChatAttachments }, publish) {
	const raw = await db.table("channels").get([ownerPubkey, channelId]);
	if (!raw) throw new DomainError("канал не найден", "errors.channelNotFound");
	const existing = fromEncryptedRow(raw, dbKey);
	if (existing.role !== "owner") throw new DomainError("редактировать канал может только владелец", "errors.onlyOwnerCanEditChannel");

	// Одна и та же метка времени идёт и в подписанное событие (created_at), и
	// в updatedAt локальной строки владельца — та же величина, что получат
	// читатели через event.created_at в receiveChannelMetadata (см. выше).
	const editedAt = Math.floor(Date.now() / 1000);
	const merged = {
		...existing,
		name: name ?? existing.name,
		description: description ?? existing.description,
		rules: rules ?? existing.rules,
		avatar: avatarDescriptor !== undefined ? avatarDescriptor : existing.avatar,
		allowChatAttachments: allowChatAttachments ?? existing.allowChatAttachments,
		updatedAt: editedAt,
	};
	// lastEventId дописывается ниже, ПОСЛЕ подписи metaEvent (id известен только
	// после sign()) — держит owner-строку в паре с тем же LWW-инвариантом,
	// что и читатели через receiveChannelMetadata (isNewerVersion, T7/C-2).

	const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([ownerPubkey, channelId]), dbKey);
	const keyRow = fromEncryptedRow(await db.table("channelKeys").get([ownerPubkey, channelId, meta.currentVersion]), dbKey);
	const metaContent = encryptChannelContent(
		JSON.stringify({
			name: merged.name,
			description: merged.description,
			rules: merged.rules,
			avatar: merged.avatar,
			allowChatAttachments: merged.allowChatAttachments,
		}),
		keyRow.channelKey,
		meta.currentVersion,
	);
	const metaEvent = sign(
		{
			kind: 30060,
			content: metaContent,
			tags: [
				["d", channelId],
				["h", existing.channelTopic],
			],
			created_at: editedAt,
		},
		ownerPrivKey,
	);
	await requirePublishOk(publish, metaEvent);
	merged.lastEventId = metaEvent.id;
	await db.table("channels").put(toEncryptedRow(merged, CHANNELS_PLAINTEXT_FIELDS, dbKey));
}

// Этап 50-довесок-2 (найдено пользователем: канал нельзя было удалить) — тот же
// приём, что deletePost (kind 5, NIP-09, АДРЕСУЕМОЕ удаление по a-тегу
// "30060:{ownerPubkey}:{channelId}") — переживает republish/смену event.id при
// правках метаданных, в отличие от удаления по конкретному "e"-тегу события.
// Владелец не ждёт собственное эхо — deleteChannelLocally применяется сразу же.
export async function deleteChannel(ownerPubkey, ownerPrivKey, dbKey, channelId, publish) {
	const raw = await db.table("channels").get([ownerPubkey, channelId]);
	if (!raw) throw new DomainError("канал не найден", "errors.channelNotFound");
	const existing = fromEncryptedRow(raw, dbKey);
	if (existing.role !== "owner") throw new DomainError("удалить канал может только владелец", "errors.onlyOwnerCanDeleteChannel");

	const event = buildAddressableDeletionEvent(ownerPrivKey, 30060, channelId, [["h", existing.channelTopic]]);
	await requirePublishOk(publish, event);
	await deleteChannelLocally(ownerPubkey, dbKey, channelId);
}

// Приём kind-5 удаления канала подписчиком (transport.js маршрутизирует сюда).
// ДВОЙНАЯ проверка авторства (тот же принцип, что receivePost/receiveBanAnnouncement
// не доверяют тегам напрямую): (1) event.pubkey (реальный подписант, из unwrap/
// verify, не подделываемый) обязан совпасть с pubkey, УКАЗАННЫМ в самом a-теге
// (защита от "подписал одним ключом, сослался на другой канал в теге"), И (2) с
// channelRow.creatorPubkey, уже известным ЛОКАЛЬНО из момента получения VIEW-гранта
// (защита от подделки самого тега целиком третьей стороной). channelName читается
// ДО deleteChannelLocally — нужен для текста уведомления (transport.js).
export async function receiveChannelDeletion(ownerPubkey, dbKey, event) {
	const aTag = event.tags.find((t) => t[0] === "a");
	if (!aTag) return { applied: false };
	const [kindStr, taggedPubkey, channelId] = aTag[1].split(":");
	if (kindStr !== "30060") return { applied: false };

	const raw = await db.table("channels").get([ownerPubkey, channelId]);
	if (!raw) return { applied: false };
	const channelRow = fromEncryptedRow(raw, dbKey);
	if (event.pubkey !== taggedPubkey || event.pubkey !== channelRow.creatorPubkey) return { applied: false };

	const channelName = channelRow.name;
	await deleteChannelLocally(ownerPubkey, dbKey, channelId);
	return { applied: true, channelId, channelName };
}

// kind 30054 — если МОЙ pubkey появился в allowedAuthors и я ещё не owner — апгрейд
// роли available -> subscriber (чисто локальный эффект, не отдельное сетевое событие).
export async function receiveAllowlistUpdate(ownerPubkey, dbKey, myPubkey, event) {
	const channelTag = event.tags.find((t) => t[0] === "h"); // routing-тег, см. createChannel
	if (!channelTag) return;
	const channelRow = await db
		.table("channels")
		.where("channelTopic")
		.equals(channelTag[1])
		.and((r) => r.ownerPubkey === ownerPubkey)
		.first();
	// Этап 74 — найдено живой проверкой (тот же revoke/re-grant race, что
	// receiveChannelMetadata выше): "неизвестный канал" здесь может быть
	// ТРАНЗИТНЫМ (unview ещё не сменился повторным грантом) — throw делает
	// событие ретраебельным вместо permanent silent loss.
	if (!channelRow) throw new ChannelContentNotReadyError();
	if (channelRow.role === "owner") return;

	// Этап 74 — найдено живой проверкой (CONTRACTS.md/DESIGN.md "Этап 74"): throw,
	// не silent no-op — тот же приём, что receiveChannelMetadata (М3-класс для
	// каналов). verified===null здесь конфлирует "нет нужной версии" И "подделка"
	// (parseAndVerifyAllowlist не различает) — принятый компромисс: подделка тоже
	// будет буферизована и безвредно отброшена по TTL, не проходя повторных проверок.
	const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([ownerPubkey, channelRow.id]), dbKey);
	if (!meta) throw new ChannelContentNotReadyError();
	const keyRowRaw = await db.table("channelKeys").get([ownerPubkey, channelRow.id, meta.currentVersion]);
	if (!keyRowRaw) throw new ChannelContentNotReadyError();
	const keyRow = fromEncryptedRow(keyRowRaw, dbKey);

	// Найдено при написании тестов Этапа 74 (не живой находкой): parseAndVerifyAllowlist
	// строит карту {[версия из заголовка события]: keyRow.channelKey (ключ meta.currentVersion
	// у Бобa)} — если событие несёт ЧУЖУЮ (более новую, ещё не полученную Бобом) версию,
	// это НЕ "неизвестная версия" (та ветка decryptChannelContent вернула бы null), а
	// "версия совпала по номеру, но ключ не тот" -> AEAD auth-фейл -> decryptChannelContent
	// БРОСАЕТ (см. её же комментарий: "либо null, либо throw, вызывающий решает"). Без этого
	// catch необработанное "invalid tag" ушло бы дальше как непредвиденная ошибка (transport.js
	// не буферизует её, retry никогда не случится) — тот же М3-класс, просто другой канал throw.
	let verified;
	try {
		verified = parseAndVerifyAllowlist(event, keyRow.channelKey, channelRow.creatorPubkey);
	} catch {
		throw new ChannelContentNotReadyError();
	}
	if (verified === null) throw new ChannelContentNotReadyError();

	// Этап 74 — Часть C, C-2 (CONTRACTS.md/DESIGN.md "Этап 74"): F-CH-05 —
	// несколько ревизий allowlist ОДНОЙ keyVersion реальны (добавление читателя
	// без ротации ключа) — старая ревизия, доставленная ПОСЛЕ новой, не должна
	// откатывать список читателей (транзитная потеря доступа только что
	// добавленному). lastEventId — уже применённая ревизия ЭТОЙ keyVersion.
	const existingAllowlistRaw = await db.table("commentAllowlists").get([ownerPubkey, channelRow.id, verified.version]);
	if (!isNewerVersion({ createdAt: event.created_at, id: event.id }, { createdAt: existingAllowlistRaw?.lastEventCreatedAt, id: existingAllowlistRaw?.lastEventId })) {
		return;
	}

	await db.table("commentAllowlists").put(
		toEncryptedRow(
			{
				ownerPubkey,
				channelId: channelRow.id,
				keyVersion: verified.version,
				allowedAuthors: verified.allowedAuthors,
				lastEventCreatedAt: event.created_at,
				lastEventId: event.id,
			},
			COMMENT_ALLOWLISTS_PLAINTEXT_FIELDS,
			dbKey,
		),
	);
	// Апгрейд роли по списку владельца — только если человек сам не отписался
	// (unsubscribedAt проставляет unsubscribeFromChannelAction, сбрасывает повторная подписка).
	if (verified.allowedAuthors.includes(myPubkey) && !channelRow.unsubscribedAt) {
		await db.table("channels").update([ownerPubkey, channelRow.id], { role: "subscriber" });
	}
}

// Подписка — ЛОКАЛЬНОЕ решение подписчика, срабатывает мгновенно и не зависит от того,
// онлайн ли владелец: право писать даёт владение ключом канала (VIEW уже выдан группой,
// которую выбрал владелец), а не список, подписанный владельцем. Владельцу уходит
// приватный сигнал (3002) — только чтобы он вёл список подписчиков; сбой его отправки
// подписку НЕ отменяет (возвращаем notified:false, UI не показывает это как ошибку).
// Только из "available": у "owner"/"subscriber" делать нечего.
export async function subscribeToChannelAction(ownerPubkey, ownerPrivKey, channelId, publish) {
	const channelRow = await db.table("channels").get([ownerPubkey, channelId]);
	if (!channelRow) throw new DomainError("канал не найден", "errors.channelNotFound");
	if (channelRow.role !== "available") return { notified: true };

	await db.table("channels").update([ownerPubkey, channelId], { role: "subscriber", unsubscribedAt: null });
	try {
		await sendSubscribeRequest(ownerPrivKey, channelRow.creatorPubkey, channelId, publish);
		return { notified: true };
	} catch {
		return { notified: false };
	}
}

// «Отписаться» — обратно в "available" (канал снова в «Доступные»). unsubscribedAt —
// чтобы запоздавший allowlist-апдейт владельца (receiveAllowlistUpdate ниже) не вернул
// роль "subscriber" против воли человека.
export async function unsubscribeFromChannelAction(ownerPubkey, ownerPrivKey, channelId, publish) {
	const channelRow = await db.table("channels").get([ownerPubkey, channelId]);
	if (!channelRow) throw new DomainError("канал не найден", "errors.channelNotFound");
	if (channelRow.role !== "subscriber") return { notified: true };

	await db.table("channels").update([ownerPubkey, channelId], { role: "available", unsubscribedAt: Math.floor(Date.now() / 1000) });
	try {
		await sendUnsubscribeRequest(ownerPrivKey, channelRow.creatorPubkey, channelId, publish);
		return { notified: true };
	} catch {
		return { notified: false };
	}
}

// Этап 55 — задним числом довыдаёт self-грант владельческим каналам, созданным ДО
// этого фикса (createChannel выше теперь всегда шлёт self-грант при создании, но
// уже существующие каналы, включая реальные каналы пользователя, никогда его не
// получали). Вызывается из transport.js's connect() при каждом подключении —
// дёшево и идемпотентно: канал, где self уже есть в channelReaders, пропускается
// без единого сетевого запроса. Best-effort — сбой публикации для ОДНОГО канала
// (например relay временно недоступен) не должен прерывать обработку остальных.
export async function backfillOwnChannelGrants(ownerPubkey, ownerPrivKey, dbKey, publish) {
	const owned = await listOwnedChannels(ownerPubkey, dbKey);
	let backfilledCount = 0;

	for (const channel of owned) {
		const existingReader = await db.table("channelReaders").get([ownerPubkey, channel.id, ownerPubkey]);
		if (existingReader) continue;

		try {
			const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([ownerPubkey, channel.id]), dbKey);
			const keyRow = fromEncryptedRow(await db.table("channelKeys").get([ownerPubkey, channel.id, meta.currentVersion]), dbKey);
			const channelForGrant = { channelId: channel.id, channelTopic: channel.channelTopic, channelKey: keyRow.channelKey };
			await sendViewGrant(ownerPubkey, ownerPrivKey, channelForGrant, ownerPubkey, meta.currentVersion, publish);
			await db.table("channelReaders").put({ ownerPubkey, channelId: channel.id, readerPubkey: ownerPubkey });
			backfilledCount++;
		} catch {
			// сбой для этого канала (relay недоступен и т.п.) — не ронять обработку остальных
		}
	}

	return backfilledCount;
}
