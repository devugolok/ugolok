// Размер поста. Пост уходит ОДНИМ событием relay (kind 30061, содержимое — JSON, зашифрованный
// ключом канала и закодированный base64). strfry режет сообщения длиннее maxEventSize
// (server/strfry, deploy/island*: strfry.conf) — с 2026-10-22 это 262144 байт (256 КБ) на prod и
// test (было 65536). Кроме видимой длины (40 000 знаков — решение владельца 2026-10-22) действует
// предел по байтам: кириллица в UTF-8 — 2 байта на знак, base64 — ещё +33 %. Клиент держит запас
// POST_EVENT_MARGIN_BYTES под погрешность оценки и служебные поля: 40 000 знаков кириллицей
// (~108 КБ) и даже 40 000 знаков любого письма укладываются; упереться можно только во вложения.
// Форма показывает заполненность по худшему из двух пределов.
import { DomainError } from "../errors.js";

export const POST_MAX_PLAIN_LENGTH = 40000;
// Единственное место, где записан предел relay; если на сервере он другой — менять здесь.
export const RELAY_MAX_EVENT_BYTES = 262144;
export const POST_EVENT_MARGIN_BYTES = 16384;
// Предел, по которому клиент решает «пост влезет» (форма и проверка перед отправкой).
export const POST_MAX_EVENT_BYTES = RELAY_MAX_EVENT_BYTES - POST_EVENT_MARGIN_BYTES;
// Оценка до загрузки вложений и подписи: дескриптор вложения (digest, ключ, имя, превью,
// адрес сервера) — с запасом; конверт события (id, pubkey, sig, теги, ["EVENT", …]).
export const ATTACHMENT_ESTIMATE_BYTES = 700;
export const ENVELOPE_ESTIMATE_BYTES = 900;
// Заголовок шифртекста канала: версия ключа (4) + nonce (12) + тег Poly1305 (16).
const CIPHER_OVERHEAD_BYTES = 32;

const encoder = new TextEncoder();

export function utf8Length(s) {
	return encoder.encode(s).length;
}

// Сколько байт займёт сообщение ["EVENT", event] — то, что меряет relay.
export function relayMessageBytes(event) {
	return utf8Length(JSON.stringify(["EVENT", event]));
}

// Оценка размера события поста ДО шифрования и подписи (форма, во время ввода и на отправке).
// attachments — уже известные дескрипторы (правка поста), extraAttachments — ещё не загруженные.
export function estimatePostEventBytes({ text, title = null, attachments = [], extraAttachments = 0 }) {
	const payload = JSON.stringify({ text, attachments, status: "published", dueAt: null, done: null, title: title || null, linkUrl: null, tags: [], publishedAt: 1700000000 });
	const payloadBytes = utf8Length(payload) + extraAttachments * ATTACHMENT_ESTIMATE_BYTES;
	return 4 * Math.ceil((payloadBytes + CIPHER_OVERHEAD_BYTES) / 3) + ENVELOPE_ESTIMATE_BYTES;
}

// Перед публикацией: событие, которое relay всё равно отвергнет, не отправляем, а честно говорим почему.
export function assertFitsRelay(event) {
	const bytes = relayMessageBytes(event);
	if (bytes > POST_MAX_EVENT_BYTES) {
		throw new DomainError(`событие ${bytes} байт больше предела ${POST_MAX_EVENT_BYTES} (relay ${RELAY_MAX_EVENT_BYTES} минус запас)`, "errors.postTooLarge", { maxKb: POST_MAX_EVENT_BYTES / 1024 });
	}
}
