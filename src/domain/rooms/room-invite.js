// Приглашение в комнату "Быстрой связи" — настоящая ссылка вида
// https://<сайт>/r#<данные>, которую можно нажать в СМС/Телеграме
// (решение К1, 2026-10-10). Раньше это была копируемая строка roomlink:v1:…,
// а первая версия ссылки — https://<сайт>/#/r/<данные>; оба старых вида
// по-прежнему понимаются, чтобы уже разосланное не сломалось.
//
// Отдельный путь /r (а не только фрагмент) — ради Android App Links:
// система сопоставляет ссылку с приложением по адресу, фрагмент ей не виден;
// у "/#/r/…" адрес — это вся главная, приложение перехватывало бы любой
// заход на сайт. Сами данные — по-прежнему во фрагменте (после #): браузер
// не отправляет его на сервер, пароль комнаты не попадает ни в логи Caddy,
// ни в Referer. Протокол комнат не меняется — внутри тот же
// {name, password, suffix}.
//
// Чистый модуль: ни window, ни location — адрес сайта и текущий адрес
// передаёт вызывающий (на вебе — текущая страница, в нативных сборках —
// публичный сайт, см. quick.jsx).

export const INVITE_PATH = "r";
// Первая версия ссылки (до App Links) — "#/r/<данные>" на главной.
export const INVITE_HASH_PREFIX = "#/r/";
const LEGACY_PREFIX = "roomlink:v1:";

function toBase64Url(text) {
	const bytes = new TextEncoder().encode(text);
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64(encoded) {
	const std = encoded.replace(/-/g, "+").replace(/_/g, "/");
	const padded = std + "=".repeat((4 - (std.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
	return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function parsePayload(encoded) {
	try {
		const { name, password, suffix } = JSON.parse(fromBase64(encoded));
		if (typeof name !== "string" || typeof password !== "string" || typeof suffix !== "string") return null;
		if (!suffix) return null;
		return { name, password, suffix };
	} catch {
		return null;
	}
}

export function encodeInvitePayload({ name, password, suffix }) {
	return toBase64Url(JSON.stringify({ name, password, suffix }));
}

// baseUrl — адрес страницы приложения ("https://ugolok.tech/"): ссылка —
// путь r рядом с ней (свой сервер в подкаталоге тоже работает).
export function buildInviteUrl(baseUrl, invite) {
	const base = baseUrl.split("#")[0].replace(/\/r$/, "/");
	return new URL(INVITE_PATH, base).href + "#" + encodeInvitePayload(invite);
}

// Адрес, по которому открыли приложение: {pathname, hash}. Новый вид —
// путь …/r + данные во фрагменте; старый — "#/r/<данные>" на любом пути.
export function parseInviteLocation({ pathname = "", hash = "" } = {}) {
	if (typeof hash !== "string") return null;
	if (hash.startsWith(INVITE_HASH_PREFIX)) return parsePayload(hash.slice(INVITE_HASH_PREFIX.length));
	if (typeof pathname === "string" && /\/r\/?$/.test(pathname) && hash.length > 1) return parsePayload(hash.slice(1));
	return null;
}

// Совместимость: только фрагмент старого вида.
export function parseInviteHash(hash) {
	if (typeof hash !== "string" || !hash.startsWith(INVITE_HASH_PREFIX)) return null;
	return parsePayload(hash.slice(INVITE_HASH_PREFIX.length));
}

// Произвольный текст, который человек вставил руками или который пришёл в
// приложение от системы (Android App Links): полная ссылка любого вида,
// ссылка с пробелами/переносом из мессенджера, или старый roomlink:v1:.
export function parseInviteText(text) {
	if (typeof text !== "string") return null;
	const trimmed = text.trim();
	if (trimmed.startsWith(LEGACY_PREFIX)) return parsePayload(trimmed.slice(LEGACY_PREFIX.length));
	const old = trimmed.indexOf(INVITE_HASH_PREFIX);
	if (old !== -1) return firstPayload(trimmed.slice(old + INVITE_HASH_PREFIX.length));
	const match = trimmed.match(/\/r\/?#([A-Za-z0-9_\-+/=]+)/);
	return match ? parsePayload(match[1]) : null;
}

function firstPayload(rest) {
	const encoded = rest.match(/^[A-Za-z0-9_\-+/=]+/);
	return encoded ? parsePayload(encoded[0]) : null;
}
