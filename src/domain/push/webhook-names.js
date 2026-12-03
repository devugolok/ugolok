// webhook-names.js — имена бесед для вебхука (ТЗ notify-webhook §3.1, Н1).
// Без зависимостей: панель и тесты берут проверки напрямую.
//
// h kind 445 — это 1:1-беседа (mlsGroups: groupId → contactPubkey), поэтому имя
// беседы — имя собеседника из его профиля. Безымянных собеседников пропускаем:
// подставлять префикс pubkey (как usernameFor) нельзя — он раскрыл бы ключ.

export const WEBHOOK_CHAT_NAMES_MAX = 200;
export const WEBHOOK_CHAT_NAME_MAX = 64; // кодовых точек — мост считает руны так же

// Управляющие, bidi-переключатели (U+202A–202E, U+2066–2069, U+200E/200F,
// U+061C) и разделители строк U+2028/2029 — мост такие имена отвергает.
// eslint-disable-next-line no-control-regex
const STRIP = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const GROUP_ID = /^[0-9a-f]{64}$/;

/** Имя → безопасная строка ≤64 кодовых точек или "" (не отправлять). */
export function sanitizeWebhookChatName(name) {
	if (typeof name !== "string") return "";
	let s = name.replace(STRIP, " ").replace(LONE_SURROGATE, "").replace(/\s+/g, " ").trim();
	if (!s) return "";
	const cps = Array.from(s);
	if (cps.length > WEBHOOK_CHAT_NAME_MAX) s = cps.slice(0, WEBHOOK_CHAT_NAME_MAX).join("").trimEnd(); // Array.from режет по кодовым точкам — пар суррогатов не рвёт
	return s;
}

/**
 * entries: [{ groupId, name }] → { groupId: имя } — только валидные h с
 * непустым именем, не больше 200 (порядок groupId — детерминированный).
 */
export function buildWebhookChatNames(entries) {
	const out = {};
	const sorted = [...entries].filter((e) => e && GROUP_ID.test(e.groupId ?? "")).sort((a, b) => (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0));
	let n = 0;
	for (const { groupId, name } of sorted) {
		if (n >= WEBHOOK_CHAT_NAMES_MAX) break;
		if (groupId in out) continue;
		const clean = sanitizeWebhookChatName(name);
		if (!clean) continue;
		out[groupId] = clean;
		n++;
	}
	return out;
}

/** Стабильная сериализация карты — для сравнения «изменились ли имена». */
export function webhookChatNamesCanonical(map) {
	return JSON.stringify(Object.keys(map).sort().map((k) => [k, map[k]]));
}
