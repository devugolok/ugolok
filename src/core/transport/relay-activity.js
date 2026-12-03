// Живой трафик relay: когда пришёл последний кадр от каждого адреса. Индикатор
// статуса сервисов (services-status-panel.jsx) не объявляет relay «недоступным»
// по проваленной пробе, если основное соединение с ним открыто и кадры идут:
// на узком канале (телефон через VPN, 2026-10-21) новый WebSocket пробы ждал за
// мегабайтами видео и не успевал, а сообщения при этом доходили.
const lastFrameAt = new Map(); // нормализованный url -> ms
export const RELAY_LIVE_MS = 60_000; // > heartbeat 25 с: у открытого сокета кадр есть минимум раз в ~25 с
const OPEN_STATES = new Set(["connected", "subscribed", "authenticating"]);

export function normalizeRelayUrl(url) {
	if (typeof url !== "string") return "";
	return url.trim().toLowerCase().replace(/\/+$/, "");
}

export function noteRelayFrame(url, now = Date.now()) {
	const key = normalizeRelayUrl(url);
	if (key) lastFrameAt.set(key, now);
}

// state — состояние основного соединения с этим relay (relay-pool getMembers), если известно.
export function isRelayLive(url, { now = Date.now(), freshMs = RELAY_LIVE_MS, state } = {}) {
	if (state !== undefined && !OPEN_STATES.has(state)) return false;
	const at = lastFrameAt.get(normalizeRelayUrl(url));
	return at !== undefined && now - at <= freshMs;
}

export function _resetRelayActivityForTests() {
	lastFrameAt.clear();
}
