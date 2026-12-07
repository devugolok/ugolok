import { bytesToHex } from "@noble/hashes/utils.js";
import { db } from "../../core/store/database.js";
import { acceptWelcome, bumpChatGeneration, computeGroupId } from "./chat.js";
import { putChatTombstone } from "./chat-tombstone.js";
import { toEncryptedRow, fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { INBOX_REQUESTS_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";
import { DomainError } from "../errors.js";
import { isRetiredKeyWelcomeError } from "./welcome-error.js";
import { markJournalDedupRead } from "../notifications/journal.js";
import { markJournalReadDedup } from "../notifications/journal-read.js";
import { isBeforeChatDeletion, welcomeIsOldDeletedChat } from "./chat-tombstone.js";

// Этап 49-довесок (найдено живым E2E, этап 50) — таблица contacts вытеснена
// единой contactRelationships (CONTACTS-FSM.md), но остаётся в схеме и
// перманентно пуста после однократной миграции (contact-runtime.js). Запрос
// к старой таблице здесь молча ломал автопринятие Welcome от УЖЕ принятых
// контактов — каждый Welcome шёл в inbox незнакомца, даже от настоящего
// контакта. state — plaintext поле индекса [owner+peer], расшифровка не нужна.
export async function isKnownContact(ownerPubkey, candidatePubkey) {
	const row = await db.table("contactRelationships").get([ownerPubkey, candidatePubkey]);
	return row?.state === "CONTACT";
}

// welcomeWireBytes хранится СЫРЫМ, joinFromWelcome НЕ вызывается здесь — Welcome
// остаётся нераспакованным, пока пользователь явно не примет решение (accept/reject).
// generation (Этап 5, З5.7) — из тега ["gen", N] rumor'а; 0 по умолчанию (старые
// вызовы/redelivery старого формата) — тот же дефолт, что acceptWelcome.
// Один отправитель, пока заявка не принята и не отклонена — один ключ журнала
// и один тост (повторы того же Welcome не плодят стену записей).
export function inboxDedupKey(senderPubkey) {
	return `inbox:${senderPubkey}`;
}

// unreadable — join уже доказал, что этот Welcome собран на чужой KeyPackage.
// Новая доставка (другой welcomeWireBytes) флаг не наследует: тот пакет может
// совпасть с текущим ключом, «Принять» обязано попробовать ещё раз.
export async function storeInboxRequest(ownerPubkey, dbKey, senderPubkey, welcomeWireBytes, createdAt, generation = 0, extra) {
	const record = { owner: ownerPubkey, senderPubkey, welcomeWireBytes, createdAt, generation };
	if (extra?.unreadable) record.unreadable = true;
	await db.table("inboxRequests").put(toEncryptedRow(record, INBOX_REQUESTS_PLAINTEXT_FIELDS, dbKey));
}

export async function markInboxRequestUnreadable(ownerPubkey, dbKey, senderPubkey) {
	const raw = await db.table("inboxRequests").get([ownerPubkey, senderPubkey]);
	if (!raw) return;
	const row = fromEncryptedRow(raw, dbKey);
	await storeInboxRequest(ownerPubkey, dbKey, senderPubkey, row.welcomeWireBytes, row.createdAt, row.generation ?? 0, { unreadable: true });
}

export async function listInboxRequests(ownerPubkey, dbKey) {
	const raw = await db.table("inboxRequests").where("owner").equals(ownerPubkey).toArray();
	const rows = raw.map((r) => fromEncryptedRow(r, dbKey));
	const kept = [];
	for (const row of rows) {
		// Удалённая переписка: заявка старше надгробия не возвращается на экран «Чаты».
		const at = typeof row.createdAt === "number" ? row.createdAt : 0;
		if (await isBeforeChatDeletion(ownerPubkey, row.senderPubkey, at) || (await welcomeIsOldDeletedChat(ownerPubkey, row.senderPubkey, row.generation ?? 0))) {
			await db.table("inboxRequests").delete([ownerPubkey, row.senderPubkey]);
			continue;
		}
		kept.push(row);
	}
	return kept;
}

export async function acceptInboxRequest(ownerPubkey, dbKey, senderPubkey) {
	const raw = await db.table("inboxRequests").get([ownerPubkey, senderPubkey]);
	if (!raw) throw new DomainError("нет такого входящего запроса", "errors.noSuchInboxRequest");
	const row = fromEncryptedRow(raw, dbKey);
	try {
		await acceptWelcome(ownerPubkey, dbKey, senderPubkey, row.welcomeWireBytes, row.generation ?? 0);
	} catch (err) {
		// Группа пишется только после успешного join. Провал не оставляет
		// mlsGroups и не снимает заявку — иначе человек теряет и приглашение,
		// и способ начать разговор заново.
		if (err?.key === "errors.welcomeForRetiredKey" || isRetiredKeyWelcomeError(err)) {
			await markInboxRequestUnreadable(ownerPubkey, dbKey, senderPubkey);
		}
		throw err;
	}
	await db.table("inboxRequests").delete([ownerPubkey, senderPubkey]);
}

// Только локальная строка. «Начать заново» зовёт именно это: новая группа уже
// создана, надгробие здесь похоронило бы её. Кнопка «Отклонить» идёт через
// declineInboxInvite — иначе после переустановки тот же Welcome с релея
// снова рисует карточку.
export async function rejectInboxRequest(ownerPubkey, senderPubkey) {
	await db.table("inboxRequests").delete([ownerPubkey, senderPubkey]);
}

// «Отклонить» на заявке, которой нет живой переписки. Надгробие и пол
// поколения уходят своим устройствам (kind 30080), как при удалении чата:
// чистая установка поднимает их до конвертов, и старый Welcome не возвращается.
// Поколение не ниже уже лежащего в заявке, поэтому повтор с новым created_at
// и тем же поколением тоже не проходит. Более новое поколение (разговор
// начали заново) надгробие не прячет. Живой чат не трогаем: иначе следующий
// вход стёр бы его сообщения.
export async function declineInboxInvite(ownerPubkey, dbKey, senderPubkey, nowSec = Math.floor(Date.now() / 1000)) {
	const raw = await db.table("inboxRequests").get([ownerPubkey, senderPubkey]);
	const createdAt = Number(raw?.createdAt) || 0;
	const welcomeGeneration = Number(raw?.generation) || 0;
	const messages = await db.table("messages").where("[ownerPubkey+chatId]").equals([ownerPubkey, senderPubkey]).count();
	const live = messages > 0 || (dbKey ? await hasExistingConversation(ownerPubkey, dbKey, senderPubkey) : false);
	if (!live) {
		const bumped = await bumpChatGeneration(ownerPubkey, senderPubkey);
		const generation = Math.max(bumped, welcomeGeneration);
		if (generation > bumped) {
			await db.table("chatGeneration").put({ ownerPubkey, contactPubkey: senderPubkey, generation });
		}
		await putChatTombstone({
			ownerPubkey,
			contactPubkey: senderPubkey,
			groupId: bytesToHex(computeGroupId(ownerPubkey, senderPubkey)),
			deletedAt: Math.max(nowSec, createdAt),
			generation,
		});
	}
	await db.table("inboxRequests").delete([ownerPubkey, senderPubkey]);
	return { tombstone: !live };
}

// Переписка уже есть: зеркало истории или своя MLS-группа. Старый Welcome
// тогда не заявка, а повтор того, что уже в списке чатов.
export async function hasExistingConversation(ownerPubkey, dbKey, contactPubkey) {
	const messages = await db.table("messages").where("[ownerPubkey+chatId]").equals([ownerPubkey, contactPubkey]).count();
	if (messages > 0) return true;
	const groups = await db.table("mlsGroups").where("ownerPubkey").equals(ownerPubkey).toArray();
	for (const row of groups) {
		try {
			if (fromEncryptedRow(row, dbKey).contactPubkey === contactPubkey) return true;
		} catch {
			// чужая или битая строка группы не делает разговор существующим
		}
	}
	return false;
}

async function dismissInbox(ownerPubkey, dbKey, senderPubkey, opts) {
	await db.table("inboxRequests").delete([ownerPubkey, senderPubkey]);
	const dedupKey = inboxDedupKey(senderPubkey);
	await markJournalDedupRead(ownerPubkey, dedupKey);
	if (opts?.privKey) await markJournalReadDedup(ownerPubkey, opts.privKey, dbKey, dedupKey, opts.publish);
}

// true — заявка снята, потому что разговор уже есть. false — разговора нет,
// заявку оставляем (настоящий незнакомец или ещё не принятый контакт).
export async function suppressInboxForExistingChat(ownerPubkey, dbKey, contactPubkey, opts) {
	if (!(await hasExistingConversation(ownerPubkey, dbKey, contactPubkey))) return false;
	await dismissInbox(ownerPubkey, dbKey, contactPubkey, opts);
	return true;
}

export async function pruneInboxForExistingConversations(ownerPubkey, dbKey, opts) {
	const rows = await listInboxRequests(ownerPubkey, dbKey);
	const kept = [];
	for (const row of rows) {
		if (await hasExistingConversation(ownerPubkey, dbKey, row.senderPubkey)) {
			await dismissInbox(ownerPubkey, dbKey, row.senderPubkey, opts);
		} else {
			kept.push(row);
		}
	}
	return kept;
}
