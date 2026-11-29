// «Нравится» под комментарием канала (вариант «Нить»): сердечко — это обычная реакция канала ❤️ (kind 30067,
// одна реакция человека на цель, setReaction). Здесь — только чистые функции над картой реакций комментария
// ({ [reactorPubkey]: { id смайла, ts } }, reactionRowsToMap): сколько сердечек и стоит ли среди них моё,
// и оптимистичная подмена своей реакции в карте до ответа relay.
import { emojiIdByGlyph } from "./emoji-pack.js";

export const LIKE_GLYPH = "❤️";
export const LIKE_EMOJI_ID = emojiIdByGlyph(LIKE_GLYPH);

export function likeState(reactions, viewerPubkey) {
	let count = 0;
	let liked = false;
	for (const [pubkey, r] of Object.entries(reactions ?? {})) {
		if (r?.id !== LIKE_EMOJI_ID) continue;
		count += 1;
		if (pubkey === viewerPubkey) liked = true;
	}
	return { count, liked };
}

// Что отправить по нажатию на сердечко: стоит моё ❤️ — снять (null), иначе — поставить ❤️
// (реакция у человека одна, так что другая моя реакция на этот комментарий заменится сердечком).
export function nextLikeReaction(reactions, viewerPubkey) {
	return likeState(reactions, viewerPubkey).liked ? null : LIKE_GLYPH;
}

// Новая карта «цель -> реакции», где моя реакция на targetId заменена на emojiId (null — снята).
// Исходная карта не меняется (состояние Preact сравнивается по ссылке).
export function withOwnReaction(byTarget, targetId, viewerPubkey, emojiId, ts = Math.floor(Date.now() / 1000)) {
	const next = new Map(byTarget ?? []);
	const reactions = { ...(next.get(targetId) ?? {}) };
	if (emojiId) reactions[viewerPubkey] = { id: emojiId, ts };
	else delete reactions[viewerPubkey];
	next.set(targetId, reactions);
	return next;
}
