import { db } from "../../core/store/database.js";
import { toEncryptedRow, fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { CHAT_ACTIVITY_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";

// Редизайн интерфейса, этап 5 (CONTRACTS.md) — свежесть переписок для
// сортировки боковой панели (этап 10). Таблица хранит ТОЛЬКО последнее
// событие на чат — безусловный upsert, история не нужна. Вызывающая
// сторона (chat.js) решает, что считается "активностью".
export async function touchChatActivity(ownerPubkey, dbKey, chatId, lastFrom, lastAt) {
	await db.table("chatActivity").put(toEncryptedRow({ ownerPubkey, chatId, lastFrom, lastAt }, CHAT_ACTIVITY_PLAINTEXT_FIELDS, dbKey));
}

// Сортировка по lastAt УБЫВАНИЕМ в памяти — объём (число переписок
// аккаунта, не сообщений) тривиален, тот же принцип, что listChatPartners
// (ui/signals/chats.js). Все поля plaintext — fromEncryptedRow не требует
// расшифровки, вызывается по прецеденту остальных таблиц (единообразие).
export async function listConversations(ownerPubkey, dbKey) {
	const rows = await db.table("chatActivity").where("ownerPubkey").equals(ownerPubkey).toArray();
	return rows.map((r) => fromEncryptedRow(r, dbKey)).sort((a, b) => b.lastAt - a.lastAt);
}

// Строка списка чатов. Био профиля («Всем здоровья!») здесь не при чём:
// человек ждёт последнее сообщение. Служебные и удалённые не считаются.
export async function latestMessagePreview(ownerPubkey, dbKey, chatId) {
	const rows = await db
		.table("messages")
		.where("[ownerPubkey+chatId]")
		.equals([ownerPubkey, chatId])
		.filter((r) => !r.deleted && !r.ctl)
		.toArray();
	if (rows.length === 0) return { text: "", attachment: false };
	const maxRow = rows.reduce((a, b) => ((b.lamportTs ?? 0) > (a.lamportTs ?? 0) ? b : a));
	let msg;
	try {
		msg = fromEncryptedRow(maxRow, dbKey);
	} catch {
		return { text: "", attachment: false };
	}
	const text = String(msg.text ?? "").replace(/\s+/g, " ").trim();
	if (text) return { text: text.length > 140 ? `${text.slice(0, 137)}…` : text, attachment: false };
	return { text: "", attachment: Array.isArray(msg.attachments) && msg.attachments.length > 0 };
}
