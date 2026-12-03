// Постоянный кэш миниатюр «Файлов» и обложек: раньше миниатюра жила только в
// памяти вкладки, и после каждого запуска приложения ради неё заново
// скачивалась вся картинка целиком — отсюда «то сразу, то через минуту».
//
// Та же таблица `attachments`, что и у кэша вложений (content-cache.js): строка
// зашифрована ключом базы (на диске нет открытых картинок), вытеснение — тот же
// LRU по объёму и сроку. Ключ — «thumb:<вариант>:<digest>», с полными файлами
// не пересекается. Вытеснение читает всю таблицу, поэтому после записи
// миниатюры оно не запускается сразу, а откладывается и схлопывается.
import { db } from "../../core/store/database.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { evictIfNeeded } from "./content-cache.js";

const EVICT_DELAY_MS = 30_000;
let evictTimer = null;

export function thumbCacheKey(variant, digest) {
	return `thumb:${variant}:${digest}`;
}

export async function getCachedThumb(ownerPubkey, dbKey, key) {
	if (!ownerPubkey || !dbKey) return undefined;
	try {
		const row = await db.table("attachments").get([ownerPubkey, key]);
		if (!row) return undefined;
		const bytes = chacha20poly1305(dbKey, row.nonce).decrypt(row.ciphertext);
		db.table("attachments").update([ownerPubkey, key], { lastAccessedAt: Date.now() }).catch(() => {});
		return { bytes, mime: row.mime || "image/jpeg" };
	} catch {
		return undefined; // битая строка или другой ключ базы — построим заново
	}
}

export async function putCachedThumb(ownerPubkey, dbKey, key, bytes, mime = "image/jpeg") {
	if (!ownerPubkey || !dbKey || !bytes?.length) return;
	try {
		const nonce = crypto.getRandomValues(new Uint8Array(12));
		const ciphertext = chacha20poly1305(dbKey, nonce).encrypt(bytes);
		await db.table("attachments").put({ ownerPubkey, sha256: key, mime, size: bytes.length, lastAccessedAt: Date.now(), nonce, ciphertext });
	} catch {
		return; // квота/приватный режим — миниатюра просто не переживёт перезапуск
	}
	clearTimeout(evictTimer);
	evictTimer = setTimeout(() => evictIfNeeded(ownerPubkey).catch(() => {}), EVICT_DELAY_MS);
}
