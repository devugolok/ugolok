// webhook-header.js — заголовок авторизации канала «вебхук» (ТЗ notify-webhook §5.4).
// Для приёмников, которые проверяют ключ отправителя в заголовке, а не
// HMAC-подпись. Те же правила, что на мосту (agent/internal/pushbridge/webhook_header.go):
// мост проверяет сам, здесь — только чтобы показать ошибку до запроса.
export const WEBHOOK_HEADER_NAME_MAX = 64;
export const WEBHOOK_HEADER_VALUE_MAX = 1024;
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RESERVED_HEADERS = new Set([
	"host",
	"content-length",
	"content-type",
	"content-encoding",
	"transfer-encoding",
	"connection",
	"upgrade",
	"te",
	"trailer",
	"keep-alive",
	"cookie",
	"expect",
	"user-agent",
]);

/** "" — имя годится, иначе код причины, как у моста. */
export function validateWebhookHeaderName(name) {
	if (!name || name.length > WEBHOOK_HEADER_NAME_MAX || !HEADER_TOKEN_RE.test(name)) return "bad-header-name";
	const l = name.toLowerCase();
	if (RESERVED_HEADERS.has(l) || l.startsWith("proxy-") || l.startsWith("x-ugolok-")) return "reserved-header";
	return "";
}

/** "" — значение годится: печатный ASCII без CR/LF, 1…1024 символа. */
export function validateWebhookHeaderValue(value) {
	if (!value || value.length > WEBHOOK_HEADER_VALUE_MAX || !/^[\x20-\x7e]+$/.test(value)) return "bad-header-value";
	return "";
}

