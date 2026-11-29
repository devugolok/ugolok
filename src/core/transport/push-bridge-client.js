// push-bridge-client.js — HTTP-клиент моста Э-PUSH (POST/PUT/DELETE
// /push/register, NIP-98 — kind 27235). ТЗ: PROCESS-DOCS/NATIVE-APPS/
// TZ-PUSH-ANDROID.md, П3.2/П3.3. Контракт сервера — agent/internal/pushbridge/
// (nip98.go/server.go), PUSH-P1-REPORT.md.
//
// Тот же паттерн, что blossom-client.js's BUD-02-авторизация (kind 24242):
// собрать событие, подписать существующим src/core/crypto/sign.js, отправить
// как заголовок "Nostr <base64>". Не переиспользует blossom-client.js
// буквально — контракт NIP-98 (теги u/method, без expiration/x) достаточно
// другой, чтобы не натягивать общую функцию на два разных протокола.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { sign } from "../crypto/sign.js";

const NIP98_KIND = 27235;

// bodyText — точная строка тела запроса. Тег payload (NIP-98: hex sha256 тела)
// привязывает подпись к телу: перехваченный заголовок нельзя повторить с
// другим телом. Для /push/webhook сервер его требует, для /push/register —
// проверяет, если есть (старые Android-сборки без него продолжают работать).
function buildAuthEvent(method, url, bodyText) {
	const tags = [
		["u", url],
		["method", method],
	];
	if (bodyText) tags.push(["payload", bytesToHex(sha256(utf8ToBytes(bodyText)))]);
	return {
		kind: NIP98_KIND,
		created_at: Math.floor(Date.now() / 1000),
		content: "",
		tags,
	};
}

function encodeAuthHeader(event) {
	const json = JSON.stringify(event);
	const base64 = typeof btoa === "undefined" ? Buffer.from(json, "utf8").toString("base64") : btoa(json);
	return "Nostr " + base64;
}

function stripTrailingSlash(url) {
	return url.endsWith("/") ? url.slice(0, -1) : url;
}

// URL запроса (pushBridge + "/register" или "/webhook") должен байт-в-байт
// совпадать с тегом "u", который сервер сверяет (agent/internal/pushbridge/
// nip98.go) — формируется в request() один раз, и для подписи, и для запроса.
async function request(method, bridgeBaseUrl, privateKey, { body, fetchImpl = globalThis.fetch, signal, timeoutMs = 10000, path = "/register" } = {}) {
	const url = stripTrailingSlash(bridgeBaseUrl) + path;
	const bodyText = body ? JSON.stringify(body) : undefined;
	const authEvent = sign(buildAuthEvent(method, url, bodyText), privateKey);
	const res = await fetchImpl(url, {
		method,
		headers: {
			Authorization: encodeAuthHeader(authEvent),
			...(body ? { "Content-Type": "application/json" } : {}),
		},
		body: bodyText,
		signal: signal ?? AbortSignal.timeout(timeoutMs),
	});
	return res;
}

// registerPush/updatePushFilters — П3.2/П3.3. groups — массив hex h-тегов MLS-
// групп владельца ключа (agent/internal/pushbridge/store.go — "groups").
// Ответ сервера: { endpoint, topic, expires_at } (registerResponse, server.go).
async function postOrPut(method, bridgeBaseUrl, groups, privateKey, options) {
	const res = await request(method, bridgeBaseUrl, privateKey, { ...options, body: { groups: groups ?? [] } });
	if (!res.ok) {
		throw new Error(`push-bridge: ${method} /push/register -> ${res.status}`);
	}
	return res.json();
}

export function registerPush(bridgeBaseUrl, groups, privateKey, options) {
	return postOrPut("POST", bridgeBaseUrl, groups, privateKey, options);
}

export function updatePushFilters(bridgeBaseUrl, groups, privateKey, options) {
	return postOrPut("PUT", bridgeBaseUrl, groups, privateKey, options);
}

// unregisterPush — П3.2 «при выходе из аккаунта и удалении аккаунта — DELETE».
// 404 ("уже не зарегистрирован") — не ошибка вызывающего кода: конечный
// результат (нет активной регистрации) тот же, что после успешного DELETE.
export async function unregisterPush(bridgeBaseUrl, privateKey, options) {
	const res = await request("DELETE", bridgeBaseUrl, privateKey, options);
	if (!res.ok && res.status !== 404) {
		throw new Error(`push-bridge: DELETE /push/register -> ${res.status}`);
	}
}

// ---- канал «вебхук» (ТЗ notify-webhook, agent/internal/pushbridge/webhook_http.go) ----
//
// Ошибка несёт status и reason (поле error ответа: "url-scheme", "rate-limited",
// "not-a-writer", ...) — UI переводит reason в понятный текст.
// Верификация адреса (ping) идёт синхронно внутри POST/PUT/test — до ~10 с,
// поэтому таймаут здесь длиннее.
const WEBHOOK_TIMEOUT_MS = 20000;

async function webhookCall(method, path, bridgeBaseUrl, privateKey, body, options = {}) {
	const res = await request(method, bridgeBaseUrl, privateKey, { timeoutMs: WEBHOOK_TIMEOUT_MS, ...options, body, path });
	if (res.status === 204) return null;
	let data = null;
	try {
		data = await res.json();
	} catch {
		data = null;
	}
	if (!res.ok) {
		const err = new Error(`push-bridge: ${method} /push${path} -> ${res.status}`);
		err.status = res.status;
		err.reason = data?.error ?? null;
		throw err;
	}
	return data;
}

/**
 * Статус вебхука или null, если не зарегистрирован. Секрета в ответе нет.
 * 404 без {"error":"not-found"} — канал на этом мосту выключен
 * (PUSH_WEBHOOK_ENABLED, маршрута нет): бросает с reason "unavailable".
 */
export async function getWebhook(bridgeBaseUrl, privateKey, options) {
	try {
		return await webhookCall("GET", "/webhook", bridgeBaseUrl, privateKey, undefined, options);
	} catch (e) {
		if (e.status === 404 && e.reason === "not-found") return null;
		if (e.status === 404 || !e.reason) e.reason = "unavailable";
		throw e;
	}
}

/** Создать или заменить. Ответ содержит secret — показывается один раз. */
export function createWebhook(bridgeBaseUrl, body, privateKey, options) {
	return webhookCall("POST", "/webhook", bridgeBaseUrl, privateKey, body, options);
}

/** Изменить/продлить; rotate_secret:true вернёт новый secret, reenable:true — проверит адрес заново. */
export function updateWebhook(bridgeBaseUrl, body, privateKey, options) {
	return webhookCall("PUT", "/webhook", bridgeBaseUrl, privateKey, body ?? {}, options);
}

export async function deleteWebhook(bridgeBaseUrl, privateKey, options) {
	try {
		await webhookCall("DELETE", "/webhook", bridgeBaseUrl, privateKey, undefined, options);
	} catch (e) {
		if (!(e.status === 404 && e.reason === "not-found")) throw e;
	}
}

/** Тестовая доставка type:"ping". Ответ: { ok, code, status }. */
export function testWebhook(bridgeBaseUrl, privateKey, options) {
	return webhookCall("POST", "/webhook/test", bridgeBaseUrl, privateKey, undefined, options);
}
