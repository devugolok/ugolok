// self-tag.js — тег «своего» события для канала «вебхук» (ТЗ notify-webhook, В2).
//
// Каждое kind 445 Уголка несёт тег ["un", v], где
//   S = HMAC-SHA256(key = приватный ключ аккаунта, "ugolok-notify-self-key/v1")
//   v = hex(HMAC-SHA256(S, "ugolok-notify-self/v1|<kind>|<h>|<created_at>"))[:32]
// S одинаков на всех устройствах аккаунта. Мост получает S, только если
// владелец включил вебхук с «не будить на мои сообщения» — и тогда не будит
// его на события, где тег сходится. Тег ставят ВСЕ клиенты Уголка всегда:
// его наличие ничего не выдаёт, а без S значение неотличимо от случайного и
// не связывает события одного автора между собой (h и created_at разные).
// Формат совпадает с agent/internal/pushbridge/webhook_crypto.go (SelfTagValue) —
// общий тест-вектор в tests/push-self-tag.test.js и webhook_test.go.
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export const SELF_TAG_NAME = "un";

function keyBytes(privKey) {
	return typeof privKey === "string" ? hexToBytes(privKey) : privKey;
}

/** S — 32 байта, детерминированно из приватного ключа. */
export function deriveSelfKey(privKey) {
	return hmac(sha256, keyBytes(privKey), utf8ToBytes("ugolok-notify-self-key/v1"));
}

export function selfTagValue(selfKey, kind, target, createdAt) {
	return bytesToHex(hmac(sha256, selfKey, utf8ToBytes(`ugolok-notify-self/v1|${kind}|${target}|${createdAt}`))).slice(0, 32);
}

/**
 * Шаблон kind 445 с тегами h и un. Подписывается дальше эфемерным ключом,
 * как и раньше; privKey нужен только для S и наружу не уходит.
 */
export function groupEventTemplate(privKey, groupIdHex, content, createdAt = Math.floor(Date.now() / 1000)) {
	const tags = [["h", groupIdHex]];
	if (privKey) tags.push([SELF_TAG_NAME, selfTagValue(deriveSelfKey(privKey), 445, groupIdHex, createdAt)]);
	return { kind: 445, tags, content, created_at: createdAt };
}
