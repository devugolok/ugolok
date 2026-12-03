// «Другой сервер» на стартовом экране: человек вводит ОДИН адрес (домен или IP), клиент
// берёт с него <адрес>/config.json, проверяет схему тем же validateRuntimeConfig, что и
// config.json своего сайта, и применяет набор целиком: relay, Blossom, ICE и адрес выдачи
// TURN-кредов. Три отдельных поля (relay/Blossom/TURN) остались в Настройки → Диагностика
// → «Расширенно» (connection-endpoints.jsx).
import { validateRuntimeConfig } from "./runtime-config.js";
import { writeBootstrapEndpoints, readCustomServer, writeCustomServer, resetBootstrapEndpoints } from "./bootstrap-endpoints.js";

const FETCH_TIMEOUT_MS = 6000;

function isIpLikeHost(host) {
	return host === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[") || host.endsWith(".local");
}

// Что ввёл человек -> список origin'ов для пробы. «ugolok.tech», «https://ugolok.tech/»,
// «192.168.1.5:8080», «wss://home.example» — всё сводится к http(s)-origin без пути и
// логина. Без схемы пробуем https, потом http (для IP и localhost — наоборот).
export function normalizeServerInput(raw) {
	if (typeof raw !== "string") return { ok: false, error: "empty" };
	let text = raw.trim();
	if (!text) return { ok: false, error: "empty" };
	if (text.length > 300 || /\s/.test(text)) return { ok: false, error: "invalid" };
	const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
	if (hasScheme) text = text.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");
	else text = "//" + text;
	let url;
	try {
		url = new URL(hasScheme ? text : "https:" + text);
	} catch {
		return { ok: false, error: "invalid" };
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: "invalid" };
	if (url.username || url.password || !url.hostname) return { ok: false, error: "invalid" };
	if (hasScheme) return { ok: true, origins: [url.origin] };
	const https = "https://" + url.host;
	const http = "http://" + url.host;
	return { ok: true, origins: isIpLikeHost(url.hostname) ? [http, https] : [https, http] };
}

async function fetchJson(fetchImpl, url, timeoutMs) {
	const controller = typeof AbortController === "function" ? new AbortController() : null;
	const timer = setTimeout(() => controller?.abort(), timeoutMs);
	try {
		const res = await fetchImpl(url, { cache: "no-store", signal: controller?.signal });
		if (!res || !res.ok) return { error: res && res.status === 404 ? "not-config" : "unreachable" };
		try {
			return { raw: await res.json() };
		} catch {
			return { error: "not-config" };
		}
	} catch {
		return { error: "unreachable" };
	} finally {
		clearTimeout(timer);
	}
}

// Относительный адрес выдачи TURN-кредов ("/api/turn-credentials") относится к ТОМУ сайту.
function absoluteTurnUrl(origin, value) {
	if (!value) return "";
	if (value.startsWith("/")) return origin + value;
	return value;
}

// -> { ok:true, origin, name, config, hasCalls } | { ok:false, error }
// error: empty | invalid | unreachable | not-config | incomplete
export async function fetchServerConfig(input, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
	const norm = normalizeServerInput(input);
	if (!norm.ok) return norm;
	if (typeof fetchImpl !== "function") return { ok: false, error: "unreachable" };
	let lastError = "unreachable";
	for (const origin of norm.origins) {
		const got = await fetchJson(fetchImpl, origin + "/config.json", timeoutMs);
		if (got.error) {
			lastError = got.error === "not-config" || lastError === "unreachable" ? got.error : lastError;
			continue;
		}
		const config = validateRuntimeConfig(got.raw);
		if (!config.relays?.length || !config.blossomServers?.length) return { ok: false, error: Object.keys(config).length ? "incomplete" : "not-config" };
		const turnCredentialsUrl = absoluteTurnUrl(origin, config.turnCredentialsUrl);
		const hasCalls = Boolean(turnCredentialsUrl) || Boolean(config.iceServers?.length);
		return { ok: true, origin, name: config.instanceName || new URL(origin).hostname, config: { ...config, turnCredentialsUrl }, hasCalls };
	}
	return { ok: false, error: lastError };
}

// Применить найденное целиком. Дальше клиент ходит по этим адресам при входе.
export function applyServerConfig(found, storage) {
	const { origin, name, config } = found;
	writeBootstrapEndpoints({ relayUrl: config.relays[0], blossomUrl: config.blossomServers[0], iceServers: config.iceServers }, storage);
	return writeCustomServer({ origin, name, turnCredentialsUrl: config.turnCredentialsUrl || "" }, storage);
}

export function resetServerConfig(storage) {
	resetBootstrapEndpoints(storage);
}

export function currentCustomServer(storage) {
	return readCustomServer(storage);
}

// Имя «своего» сервера по умолчанию — домен, с которого открыт сайт (в нативных оболочках
// и на localhost — официальный).
export function defaultServerHost(loc = typeof location !== "undefined" ? location : null) {
	const host = loc?.hostname ?? "";
	if (!host || host === "localhost" || host === "tauri.localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "ugolok.tech";
	return host;
}
