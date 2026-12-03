// src/config.js — единая точка доступа к build-time константам.
// Источник — define в vite.config.js (__BUILD_*__), НЕ import.meta.env.
export const BUILD_DEFAULT_RELAYS =
	typeof __BUILD_DEFAULT_RELAYS__ !== "undefined"
		? __BUILD_DEFAULT_RELAYS__
		: [];
export const BUILD_BOOTSTRAP_RELAYS =
	typeof __BUILD_BOOTSTRAP_RELAYS__ !== "undefined"
		? __BUILD_BOOTSTRAP_RELAYS__
		: [];
export const BUILD_DEFAULT_BLOSSOM_SERVERS =
	typeof __BUILD_DEFAULT_BLOSSOM_SERVERS__ !== "undefined"
		? __BUILD_DEFAULT_BLOSSOM_SERVERS__
		: [];
export const BUILD_DEFAULT_ICE_SERVERS =
	typeof __BUILD_DEFAULT_ICE_SERVERS__ !== "undefined"
		? __BUILD_DEFAULT_ICE_SERVERS__
		: [];
export const BUILD_HASH =
	typeof __BUILD_HASH__ !== "undefined" ? __BUILD_HASH__ : "dev";
// Э1.5/§4.3 — platform.info().appVersion.
export const APP_VERSION =
	typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.0.0-dev";
// К1 — публичный адрес сайта для ссылок-приглашений из нативных сборок (у
// их страницы нет своего адреса в интернете). Веб берёт адрес текущей страницы.
export const BUILD_SITE_URL =
	typeof __BUILD_SITE_URL__ !== "undefined" ? __BUILD_SITE_URL__ : "https://ugolok.tech/";
// CONTRACTS.md §DISCOVERY, T9 — пустая строка -> кнопка "Пожаловаться" скрыта.
export const BUILD_ADMIN_PUBKEY =
	typeof __BUILD_ADMIN_PUBKEY__ !== "undefined" ? __BUILD_ADMIN_PUBKEY__ : "";

// Подписанный config (docs/config.md, «Подписанный конфиг»): вшитые публичные ключи, зеркала,
// «для кого» нативный клиент (у веб-клиента — имя хоста), режим. Пусто/по умолчанию — подписанный
// слой выключен, клиент читает только плоский config.json как раньше.
export const BUILD_CONFIG_KEYS =
	typeof __BUILD_CONFIG_KEYS__ !== "undefined" ? __BUILD_CONFIG_KEYS__ : [];
export const BUILD_CONFIG_MIRRORS =
	typeof __BUILD_CONFIG_MIRRORS__ !== "undefined" ? __BUILD_CONFIG_MIRRORS__ : [];
export const BUILD_CONFIG_AUDIENCE =
	typeof __BUILD_CONFIG_AUDIENCE__ !== "undefined" ? __BUILD_CONFIG_AUDIENCE__ : "";
// "transitional" — плоский config.json своего origin принимается без подписи; "strict" — нет.
export const BUILD_CONFIG_MODE =
	typeof __BUILD_CONFIG_MODE__ !== "undefined" && __BUILD_CONFIG_MODE__ === "strict" ? "strict" : "transitional";

// Крайний запасной адрес хранилища. Читать его напрямую нельзя — только через
// domain/files/servers.js (uploadTarget / readCandidates): иначе config.json и
// настройки пользователя не действуют (ТЗ-05). Тест tests/server-addressing.test.js
// запрещает возврат.
export function getBuildBlossomServers() {
	return [...BUILD_DEFAULT_BLOSSOM_SERVERS];
}
