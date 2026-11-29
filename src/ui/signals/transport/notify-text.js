// Тексты уведомлений: имя автора, обрезка текста, название канала. Вынесено из transport.js
// без изменений (transport-decomposition.md, шаг 1).
import { profiles } from "../contacts.js";
import { personLabel } from "../../person-label.js";
import { toPreviewText } from "../../../core/markdown/preview.js";
import { db } from "../../../core/store/database.js";
import { fromEncryptedRow } from "../../../core/store/encrypted-table.js";

// Этап 47-довесок-3 — "сделай уведомления информативными" (пользователь). Профиль
// может быть ещё не закэширован на момент прихода события (fetchProfiles — сеть) —
// вызывающий код обязан await ensureProfilesFetched([pubkeyHex], fetchProfiles) ДО
// вызова этого хелпера, иначе первое уведомление от нового автора покажет усечённый
// pubkey вместо имени (не идеально, но не хуже, чем остальной UI в том же случае).
export function usernameFor(pubkeyHex) {
	const profile = pubkeyHex in profiles.value ? profiles.value[pubkeyHex] : undefined;
	return personLabel(pubkeyHex, profile).text;
}

// Markdown-этап E — тело браузерных уведомлений через toPlainText (CONTRACTS.md,
// "Markdown — Этап E"): снимает markdown-синтаксис ДО обрезки по длине, иначе
// обрезка могла бы разрезать маркер пополам.
export function truncateForNotification(text, maxLength = 120) {
	return toPreviewText(text, { maxLength });
}

export async function channelNameFor(ownerPubkey, dbKey, channelId) {
	if (!channelId) return "неизвестном канале";
	const raw = await db.table("channels").get([ownerPubkey, channelId]);
	const row = raw ? fromEncryptedRow(raw, dbKey) : null;
	return row?.name || "канале без названия";
}
