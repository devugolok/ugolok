import { BUILD_DEFAULT_RELAYS, BUILD_SITE_URL } from "../../../config.js";
import { buildInviteUrl } from "../../../domain/rooms/room-invite.js";
import { pendingInvite } from "../../signals/rooms.js";
import { readBootstrapEndpoints, getCachedTurnCredsExpiry } from "../../../domain/settings/bootstrap-endpoints.js";
import { isTraceEnabled, record as traceRecord } from "../../../core/diag/call-trace.js";

// Часть экрана Quick Connect (см. index.jsx) — вынесено при разбиении quick.jsx на папку, без изменения поведения.

// TZ-diag-trace.md §1 — то же решение "писать или нет", что call.js делает
// для 1:1 (см. configureCallRuntime): один раз на сессию комнаты, здесь.
export function roomTraceOptions() {
	if (!isTraceEnabled()) return {};
	return { onTrace: traceRecord, getIceCredsExpiryMs: getCachedTurnCredsExpiry };
}

// ROOMS-SPEC.md §1.4 — отдельная ветка ВНЕ MainShell, переиспользует
// message-bubble.jsx через пропсы (форма сообщения совпадает), НЕ chat.jsx
// (другой жизненный цикл). room-session.js отдаёт сигналы через plain-
// callback onChange (не @preact/signals) — каждое изменение перечитывает
// снимок present()/getMessages()/getRoomState() в локальный state.
export function bootstrapRelayUrl() {
	return readBootstrapEndpoints().relayUrl || BUILD_DEFAULT_RELAYS[0] || "ws://127.0.0.1:7777";
}
// К1 (2026-10-10) — приглашение теперь настоящая ссылка https://…/#/r/<данные>
// (domain/rooms/room-invite.js), которую можно просто нажать в СМС. На вебе —
// адрес этой же страницы (dev/test/prod/свой остров дают ссылку на себя), в
// нативных сборках у страницы нет публичного адреса (https://localhost,
// tauri://…) — берём адрес сайта из сборки (BUILD_SITE_URL).
export function encodeInviteLink(name, password, suffix) {
	const base = __TARGET__ === "web" ? location.origin + location.pathname : BUILD_SITE_URL;
	return buildInviteUrl(base, { name, password, suffix });
}


export const DESKTOP_PLATFORMS = ["windows", "macos", "linux"];

export function randomRoomPassword() {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Макет А2 — цвет аватара из pubkey: шесть оттенков вокруг --accent-hue
// (сам цвет считает CSS, .quick-ava[data-tone]), чтобы безымянные «Гости»
// различались хотя бы цветом.
const AVATAR_TONES = 6;
export function avatarTone(pubkey) {
	let h = 0;
	for (let i = 0; i < pubkey.length; i++) h = (h * 31 + pubkey.charCodeAt(i)) >>> 0;
	return h % AVATAR_TONES;
}

export function initialOf(name) {
	return [...(name || "").trim()][0]?.toUpperCase() || "?";
}

export function takePendingInvite() {
	const value = pendingInvite.value;
	pendingInvite.value = null;
	return value;
}
