// webhook.js — канал «вебхук» (ТЗ notify-webhook, PROCESS-DOCS notify-webhook/spec.md).
// Мост шлёт на адрес владельца короткий подписанный POST «что-то пришло» —
// без содержимого и без отправителя. Работает в любом клиенте (веб, десктоп,
// Android), в отличие от ntfy-канала registration.js (только Android).
//
// Тот же принцип хранения, что registration.js: приватный ключ в памяти только
// у разблокированного аккаунта, поэтому всё — по одному аккаунту в момент,
// когда его ключ есть. Локально хранится только «у аккаунта есть вебхук,
// такой-то набор групп, продлён тогда-то» — ни адреса, ни секрета.
// Имена бесед (Н1) — тоже не храним: только флажок names и SHA-256 их
// канонической записи (namesKey), чтобы понять, что пора обновить мост.
//
// Секрет подписи показывается один раз (ответ POST/rotate) и больше нигде не
// сохраняется: ни здесь, ни в localStorage — только у получателя.
import { getRuntimeConfig } from "../settings/runtime-config.js";
import { getWebhook, createWebhook, updateWebhook, deleteWebhook, testWebhook } from "../../core/transport/push-bridge-client.js";
import { deriveSelfKey } from "./self-tag.js";
import { getMyGroupIds } from "./registration.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { db } from "../../core/store/database.js";
import { fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { buildWebhookChatNames, webhookChatNamesCanonical } from "./webhook-names.js";

const STATE_KEY = "ugolok:webhook.accounts";

// Продление на мосту — раз в неделю при входе (срок жизни на мосту 90 дней,
// решение 7: «продлевается при входе»). Проверка «есть ли вебхук» на
// устройстве, которое его не заводило, — тоже не чаще раза в неделю.
export const WEBHOOK_RENEWAL_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const WEBHOOK_GROUPS_DEBOUNCE_MS = 60 * 1000;

export const WEBHOOK_KINDS = ["messages", "requests", "calls"];
export const WEBHOOK_WINDOW_MIN = 10;
export const WEBHOOK_WINDOW_MAX = 300;
export const WEBHOOK_WINDOW_DEFAULT = 30;

// Заголовок авторизации (ТЗ §5.4) — проверки в webhook-header.js (без
// зависимостей, чтобы панель и тесты брали их напрямую).
export { WEBHOOK_CHAT_NAMES_MAX, WEBHOOK_CHAT_NAME_MAX, sanitizeWebhookChatName, buildWebhookChatNames } from "./webhook-names.js";
export { WEBHOOK_HEADER_NAME_MAX, WEBHOOK_HEADER_VALUE_MAX, validateWebhookHeaderName, validateWebhookHeaderValue } from "./webhook-header.js";

// authHeader: undefined — не трогать; null или пустое имя — убрать;
// { name, value } — задать; value пустое — оставить прежнее значение (переименование).
function headerFields(authHeader) {
	if (authHeader === undefined) return {};
	const name = authHeader?.name?.trim() ?? "";
	if (!name) return { auth_header_name: "" };
	const out = { auth_header_name: name };
	if (authHeader.value) out.auth_header_value = authHeader.value;
	return out;
}

function readState() {
	if (typeof localStorage === "undefined") return {};
	try {
		return JSON.parse(localStorage.getItem(STATE_KEY)) ?? {};
	} catch {
		return {};
	}
}

function writeState(map) {
	if (typeof localStorage === "undefined") return;
	localStorage.setItem(STATE_KEY, JSON.stringify(map));
}

function setAccountState(ownerPubkey, value) {
	const map = readState();
	if (value) map[ownerPubkey] = value;
	else delete map[ownerPubkey];
	writeState(map);
}

function groupsKey(groupIds) {
	return [...groupIds].sort().join(",");
}

/**
 * Адрес моста. Решение 8: веб-клиент выводит его из адреса relay
 * (wss://relay.X → https://relay.X/push), если config.json не задал pushBridge
 * явно. Так тестовый остров получает канал без переподписи config.test.json.
 */
export function webhookBridgeUrl(cfg = getRuntimeConfig()) {
	if (cfg.pushBridge) return cfg.pushBridge;
	const relay = cfg.relays?.[0];
	if (!relay) return "";
	try {
		const u = new URL(relay);
		if (u.protocol !== "wss:" && u.protocol !== "ws:") return "";
		return `${u.protocol === "wss:" ? "https:" : "http:"}//${u.host}/push`;
	} catch {
		return "";
	}
}

export function webhookSelfKeyHex(privKey) {
	return bytesToHex(deriveSelfKey(privKey));
}

function bridgeOrThrow(options) {
	const url = options.bridgeUrl ?? webhookBridgeUrl();
	if (!url) {
		const err = new Error("webhook: no bridge");
		err.reason = "no-bridge";
		throw err;
	}
	return url;
}

function namesKey(map) {
	return bytesToHex(sha256(utf8ToBytes(webhookChatNamesCanonical(map))));
}

/**
 * Имена 1:1-бесед владельца: { groupId (h): имя собеседника }. Источник —
 * mlsGroups (groupId → contactPubkey) и зашифрованный кэш профилей
 * contactProfiles. Безымянные пропускаются, лимиты — buildWebhookChatNames.
 */
export async function getMyChatNames(ownerPubkey, dbKey, groupIds) {
	const [groupRows, profileRows] = await Promise.all([
		db.table("mlsGroups").where("ownerPubkey").equals(ownerPubkey).toArray(),
		db.table("contactProfiles").where("ownerPubkey").equals(ownerPubkey).toArray(),
	]);
	const names = new Map();
	for (const row of profileRows) {
		const p = fromEncryptedRow(row, dbKey);
		if (p.contactPubkey && typeof p.name === "string") names.set(p.contactPubkey, p.name);
	}
	const only = groupIds ? new Set(groupIds) : null;
	const entries = [];
	for (const row of groupRows) {
		const g = fromEncryptedRow(row, dbKey);
		if (only && !only.has(g.groupId)) continue;
		entries.push({ groupId: g.groupId, name: names.get(g.contactPubkey) });
	}
	return buildWebhookChatNames(entries);
}

// result — статус моста после запроса: флажок имён берём из него (истина на мосту).
function remember(ownerPubkey, groups, options, result, sentNames) {
	const value = { groupsKey: groupsKey(groups), renewedAt: options.now ?? Date.now() };
	if (result?.chat_names_enabled) {
		value.names = true;
		if (sentNames) value.namesKey = namesKey(sentNames);
	}
	setAccountState(ownerPubkey, value);
}

/** Текущий статус на мосту (null — нет вебхука). Синхронизирует локальную отметку. */
export async function loadWebhook(ownerPubkey, privKey, options = {}) {
	const status = await getWebhook(bridgeOrThrow(options), privKey, options);
	if (!status) {
		setAccountState(ownerPubkey, null);
		return status;
	}
	const state = readState()[ownerPubkey] ?? { groupsKey: null, renewedAt: 0 };
	const next = { groupsKey: state.groupsKey, renewedAt: state.renewedAt };
	if (status.chat_names_enabled) {
		next.names = true;
		// Включил другой клиент — namesKey неизвестен, ближайшая синхронизация обновит.
		if (state.names && state.namesKey) next.namesKey = state.namesKey;
	}
	setAccountState(ownerPubkey, next);
	return status;
}

/**
 * Создать вебхук. settings: { url, kinds, windowSec, suppressOwn, authHeader?, chatNames? }.
 * chatNames: true — сразу включить имена бесед (Н1, по умолчанию выключено).
 * Ответ содержит secret — показать один раз.
 */
export async function createWebhookForAccount(ownerPubkey, privKey, dbKey, settings, options = {}) {
	const bridge = bridgeOrThrow(options);
	const groups = options.groups ?? (await getMyGroupIds(ownerPubkey, dbKey));
	const names = settings.chatNames === true ? (options.chatNames ?? (await getMyChatNames(ownerPubkey, dbKey, groups))) : null;
	const result = await createWebhook(
		bridge,
		{
			url: settings.url,
			kinds: settings.kinds ?? WEBHOOK_KINDS,
			window_sec: settings.windowSec ?? WEBHOOK_WINDOW_DEFAULT,
			groups,
			self_key: settings.suppressOwn === false ? "" : webhookSelfKeyHex(privKey),
			...(settings.authHeader?.name?.trim() ? headerFields(settings.authHeader) : {}),
			...(names ? { chat_names_enabled: true, chat_names: names } : {}),
		},
		privKey,
		options,
	);
	remember(ownerPubkey, groups, options, result, names);
	return result;
}

/**
 * Изменить настройки. patch: { url?, kinds?, windowSec?, suppressOwn?, authHeader?, chatNames?, rotateSecret?, reenable? }.
 * authHeader: null — убрать заголовок; { name, value? } — задать/переименовать.
 * chatNames: true — включить имена бесед; false — выключить (мост их удаляет);
 * не задано — если имена включены, они уходят вместе с группами (полная замена).
 * Любой PUT продлевает срок на мосту.
 */
export async function updateWebhookForAccount(ownerPubkey, privKey, dbKey, patch, options = {}) {
	const bridge = bridgeOrThrow(options);
	const groups = options.groups ?? (await getMyGroupIds(ownerPubkey, dbKey));
	const body = { groups };
	if (patch.url !== undefined) body.url = patch.url;
	if (patch.kinds !== undefined) body.kinds = patch.kinds;
	if (patch.windowSec !== undefined) body.window_sec = patch.windowSec;
	if (patch.suppressOwn !== undefined) body.self_key = patch.suppressOwn ? webhookSelfKeyHex(privKey) : "";
	Object.assign(body, headerFields(patch.authHeader));
	if (patch.rotateSecret) body.rotate_secret = true;
	if (patch.reenable) body.reenable = true;
	const wantNames = patch.chatNames ?? Boolean(readState()[ownerPubkey]?.names);
	let names = null;
	if (patch.chatNames === false) body.chat_names_enabled = false;
	else if (wantNames) {
		if (patch.chatNames === true) body.chat_names_enabled = true;
		names = options.chatNames ?? (await getMyChatNames(ownerPubkey, dbKey, groups));
		body.chat_names = names;
	}
	let result;
	try {
		result = await updateWebhook(bridge, body, privKey, options);
	} catch (e) {
		// Имена выключил другой клиент — повторяем без них (и забываем флажок).
		if (e?.reason !== "chat-names-disabled" || patch.chatNames === true) throw e;
		delete body.chat_names;
		names = null;
		result = await updateWebhook(bridge, body, privKey, options);
	}
	remember(ownerPubkey, groups, options, result, names);
	return result;
}

export async function testWebhookForAccount(privKey, options = {}) {
	return testWebhook(bridgeOrThrow(options), privKey, options);
}

export async function deleteWebhookForAccount(ownerPubkey, privKey, options = {}) {
	await deleteWebhook(bridgeOrThrow(options), privKey, options);
	setAccountState(ownerPubkey, null);
}

/** Удаление аккаунта: best-effort, только если этот клиент знает о вебхуке. */
export async function unregisterWebhookForAccount(ownerPubkey, privKey, options = {}) {
	if (!readState()[ownerPubkey]) return;
	try {
		await deleteWebhookForAccount(ownerPubkey, privKey, options);
	} catch {
		setAccountState(ownerPubkey, null);
	}
}

/**
 * При каждом входе. Раз в неделю: если вебхук есть — продлить и обновить
 * группы; если этот клиент о нём не знал — один GET (вебхук мог завести
 * другой клиент того же аккаунта). Ошибки глотаются: канал не должен мешать входу.
 */
export async function syncWebhookOnLogin(ownerPubkey, privKey, dbKey, options = {}) {
	const bridge = options.bridgeUrl ?? webhookBridgeUrl();
	if (!bridge || !privKey) return;
	const now = options.now ?? Date.now();
	const checkedKey = `${STATE_KEY}.checked.${ownerPubkey}`;
	const state = readState()[ownerPubkey];
	try {
		if (!state) {
			if (typeof localStorage === "undefined") return;
			const last = localStorage.getItem(checkedKey);
			if (last !== null && now - Number(last) < WEBHOOK_RENEWAL_INTERVAL_MS) return;
			localStorage.setItem(checkedKey, String(now));
			const status = await getWebhook(bridge, privKey, options);
			if (!status) return;
		} else if (now - state.renewedAt < WEBHOOK_RENEWAL_INTERVAL_MS) {
			return;
		}
		await updateWebhookForAccount(ownerPubkey, privKey, dbKey, {}, { ...options, bridgeUrl: bridge });
	} catch (e) {
		if (e?.status === 404) setAccountState(ownerPubkey, null);
	}
}

const pending = new Map();

// Один отложенный PUT на аккаунт: группы и (если включены) имена — вместе,
// чтобы не тратить лимит мутаций моста (10 в час) на каждое переименование.
function scheduleSync(ownerPubkey, privKey, dbKey, options) {
	if (pending.has(ownerPubkey)) return;
	const schedule = options.setTimeoutImpl ?? setTimeout;
	const timer = schedule(async () => {
		pending.delete(ownerPubkey);
		try {
			const current = readState()[ownerPubkey];
			if (!current) return;
			const fresh = options.groups ?? (await getMyGroupIds(ownerPubkey, dbKey));
			let names = null;
			if (current.names) names = options.chatNames ?? (await getMyChatNames(ownerPubkey, dbKey, fresh));
			const groupsSame = groupsKey(fresh) === current.groupsKey;
			const namesSame = !names || namesKey(names) === current.namesKey;
			if (groupsSame && namesSame) return;
			await updateWebhookForAccount(ownerPubkey, privKey, dbKey, {}, { ...options, groups: fresh, ...(names ? { chatNames: names } : {}) });
		} catch (e) {
			if (e?.status === 404) setAccountState(ownerPubkey, null);
		}
	}, options.debounceMs ?? WEBHOOK_GROUPS_DEBOUNCE_MS);
	pending.set(ownerPubkey, timer);
}

/** Состав групп изменился — склеиваем и шлём PUT не чаще раза в минуту. */
export function notifyWebhookGroupsMayHaveChanged(ownerPubkey, privKey, dbKey, groupIds, options = {}) {
	const state = readState()[ownerPubkey];
	if (!state || !privKey) return;
	if (groupsKey(groupIds) === state.groupsKey) return;
	scheduleSync(ownerPubkey, privKey, dbKey, options);
}

/**
 * Имя собеседника могло измениться (пришёл новый профиль). Только если имена
 * включены; сравнение с отправленным — по хэшу, в том же отложенном PUT.
 */
export function notifyWebhookNamesMayHaveChanged(ownerPubkey, privKey, dbKey, options = {}) {
	const state = readState()[ownerPubkey];
	if (!state?.names || !privKey || !dbKey) return;
	scheduleSync(ownerPubkey, privKey, dbKey, options);
}

export function hasLocalWebhook(ownerPubkey) {
	return Boolean(readState()[ownerPubkey]);
}

export function resetWebhookStateForTests() {
	for (const t of pending.values()) clearTimeout(t);
	pending.clear();
}
