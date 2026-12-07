// Device-level endpoints до логина (localStorage). ICE в uiSettings /
// kind-событие НЕ кладётся — этого слоя достаточно для стартового экрана
// и звонков с этого устройства.
import { BUILD_DEFAULT_RELAYS, getBuildBlossomServers, BUILD_DEFAULT_ICE_SERVERS } from '../../config.js';
import { getRuntimeConfig, ensureRuntimeConfig } from './runtime-config.js';
import { logWarn } from '../../core/diag/boot-log.js';
import { sign } from '../../core/crypto/sign.js';
import { fetchTurnCredentials as fetchAgentTurnCredentials } from '../selfhost/pairing.js';

export const BOOTSTRAP_ENDPOINTS_KEY = 'ugolok.bootstrapEndpoints.v1';

function canonicalizeHttpWs(url) {
	const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
	return url.protocol + '//' + url.host + path;
}

export function parseRelayUrl(raw) {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
		return canonicalizeHttpWs(url);
	} catch {
		return null;
	}
}

export function parseBlossomUrl(raw) {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		return canonicalizeHttpWs(url);
	} catch {
		return null;
	}
}

function iceHostFromRest(rest) {
	let host = (rest || '').split(/[:/?]/)[0] || '';
	return host.replace(/^\[|\]$/g, '').toLowerCase();
}

function isLoopbackIceHost(host) {
	return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function turnHostFromServers(iceServers) {
	for (const server of iceServers || []) {
		const u = server && server.urls;
		const list = Array.isArray(u) ? u : u ? [u] : [];
		for (const url of list) {
			if (typeof url !== 'string') continue;
			const match = /^(turns?):(.+)$/i.exec(url);
			if (!match || !match[2].trim()) continue;
			const host = iceHostFromRest(match[2].trim());
			if (host) return host;
		}
	}
	return '';
}

function credentialsFromDefaults(host) {
	if (!host || isLoopbackIceHost(host)) return null;
	for (const server of BUILD_DEFAULT_ICE_SERVERS || []) {
		if (typeof server?.username !== 'string' || typeof server?.credential !== 'string') continue;
		const u = server.urls;
		const list = Array.isArray(u) ? u : u ? [u] : [];
		for (const url of list) {
			if (typeof url !== 'string') continue;
			const match = /^(turns?):(.+)$/i.exec(url);
			if (!match || !match[2].trim()) continue;
			if (iceHostFromRest(match[2].trim()) === host) {
				return { username: server.username, credential: server.credential };
			}
		}
	}
	return null;
}

// Stored ICE for the same island TURN (or leftover localhost) yields to
// build-time servers so UDP+TCP URLs and credentials stay current.
export function resolveIceServers(stored, defaults) {
	const defaultList = Array.isArray(defaults) ? defaults : [];
	const storedList = Array.isArray(stored) ? stored : [];
	const defaultHost = turnHostFromServers(defaultList);
	if (!defaultHost || isLoopbackIceHost(defaultHost)) return storedList;
	const storedHost = turnHostFromServers(storedList);
	if (!storedHost || isLoopbackIceHost(storedHost) || storedHost === defaultHost) {
		return defaultList.map((s) => ({ ...s }));
	}
	return storedList;
}

export function parseIceUrl(raw) {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	const match = /^(turns?|stuns?):(.+)$/i.exec(trimmed);
	if (!match || !match[2].trim()) return null;
	const scheme = match[1].toLowerCase();
	const rest = match[2].trim();
	const urls = scheme + ':' + rest;
	const host = iceHostFromRest(rest);
	if (isLoopbackIceHost(host)) {
		return { urls, username: 'ugolok', credential: 'ugolok-dev' };
	}
	const creds = credentialsFromDefaults(host);
	if (creds) return { urls, ...creds };
	return { urls };
}

export function iceUrlFromServers(iceServers) {
	const urls = [];
	for (const server of iceServers || []) {
		const u = server && server.urls;
		if (Array.isArray(u)) urls.push(...u);
		else if (typeof u === 'string') urls.push(u);
	}
	const turn = urls.find((u) => /^turns?:/i.test(u));
	return turn || urls[0] || '';
}

function getStorage(explicit) {
	if (explicit && typeof explicit.getItem === 'function') return explicit;
	try {
		const ls = globalThis.localStorage;
		if (ls && typeof ls.getItem === 'function') return ls;
	} catch {
		// node --test
	}
	return null;
}

// Приоритет (docs/config.md): localStorage (readBootstrapEndpoints, вызывающая
// сторона) > config.json (getRuntimeConfig — этап 4A) > BUILD_DEFAULT_* — этот
// уровень подмешивается здесь, единственном месте, где строятся дефолты.
function buildTimeDefaults() {
	const runtime = getRuntimeConfig();
	const runtimeIce = Array.isArray(runtime.iceServers) && runtime.iceServers.length > 0 ? runtime.iceServers : null;
	return {
		relayUrl: runtime.relays?.[0] ?? BUILD_DEFAULT_RELAYS[0] ?? '',
		blossomUrl: runtime.blossomServers?.[0] ?? getBuildBlossomServers()[0] ?? '',
		iceServers: (runtimeIce ?? (Array.isArray(BUILD_DEFAULT_ICE_SERVERS) ? BUILD_DEFAULT_ICE_SERVERS : [])).map((s) => ({ ...s })),
	};
}

function isValidStored(obj) {
	return (
		obj &&
		typeof obj === 'object' &&
		typeof obj.relayUrl === 'string' &&
		typeof obj.blossomUrl === 'string' &&
		Array.isArray(obj.iceServers)
	);
}

export function isLoopbackHost(urlStr) {
	if (!urlStr || typeof urlStr !== 'string') return false;
	try {
		const host = new URL(urlStr).hostname;
		return host === '127.0.0.1' || host === 'localhost' || host === '::1';
	} catch {
		return false;
	}
}

export function readBootstrapEndpoints(storage) {
	const store = getStorage(storage);
	if (!store) return buildTimeDefaults();
	let raw;
	try {
		raw = store.getItem(BOOTSTRAP_ENDPOINTS_KEY);
	} catch {
		return buildTimeDefaults();
	}
	if (!raw) return buildTimeDefaults();
	try {
		const parsed = JSON.parse(raw);
		if (!isValidStored(parsed)) return buildTimeDefaults();
		const defaults = buildTimeDefaults();
		const storedLoopback = isLoopbackHost(parsed.relayUrl) || isLoopbackHost(parsed.blossomUrl);
		if (storedLoopback && defaults.relayUrl && !isLoopbackHost(defaults.relayUrl)) return defaults;
		return {
			relayUrl: parsed.relayUrl,
			blossomUrl: parsed.blossomUrl,
			iceServers: resolveIceServers(parsed.iceServers, defaults.iceServers),
		};
	} catch {
		return buildTimeDefaults();
	}
}

export function writeBootstrapEndpoints(value, storage) {
	const store = getStorage(storage);
	const next = { ...readBootstrapEndpoints(storage) };
	if (value && typeof value === 'object') {
		if ('relayUrl' in value) {
			const parsed = parseRelayUrl(value.relayUrl);
			if (parsed) next.relayUrl = parsed;
		}
		if ('blossomUrl' in value) {
			const parsed = parseBlossomUrl(value.blossomUrl);
			if (parsed) next.blossomUrl = parsed;
		}
		if ('iceServers' in value && Array.isArray(value.iceServers)) {
			const cleaned = [];
			for (const entry of value.iceServers) {
				if (!entry || typeof entry.urls !== 'string') continue;
				const parsed = parseIceUrl(entry.urls);
				if (!parsed) continue;
				const out = { urls: parsed.urls };
				if (typeof entry.username === 'string') out.username = entry.username;
				else if (parsed.username) out.username = parsed.username;
				if (typeof entry.credential === 'string') out.credential = entry.credential;
				else if (parsed.credential) out.credential = parsed.credential;
				cleaned.push(out);
			}
			if (cleaned.length > 0) next.iceServers = cleaned;
		}
	}
	if (store) {
		try {
			store.setItem(BOOTSTRAP_ENDPOINTS_KEY, JSON.stringify(next));
		} catch {
			// quota / private mode
		}
	}
	return next;
}

export function resetBootstrapEndpoints(storage) {
	const store = getStorage(storage);
	if (store) {
		try {
			store.removeItem(BOOTSTRAP_ENDPOINTS_KEY);
		} catch {
			// ignore
		}
	}
	clearCustomServer(storage);
}

// «Другой сервер» со стартового экрана: человек ввёл ОДИН адрес, клиент взял с него
// config.json и применил набор целиком (relay, Blossom, ICE пишутся в
// bootstrapEndpoints). Здесь хранится остальное, что в тот набор не входит: откуда взяли
// и адрес выдачи TURN-кредов. Раз выбран свой сервер, TURN-кредов официального сервера
// на нём быть не должно (они выданы под другой домен) — поэтому без своего адреса
// звонки идут как есть, без выдачи кредов (не-configured).
export const CUSTOM_SERVER_KEY = 'ugolok.customServer.v1';

export function readCustomServer(storage) {
	const store = getStorage(storage);
	if (!store) return null;
	try {
		const raw = store.getItem(CUSTOM_SERVER_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed.origin !== 'string' || !parsed.origin) return null;
		return {
			origin: parsed.origin,
			name: typeof parsed.name === 'string' ? parsed.name : '',
			turnCredentialsUrl: typeof parsed.turnCredentialsUrl === 'string' ? parsed.turnCredentialsUrl : '',
		};
	} catch {
		return null;
	}
}

export function writeCustomServer({ origin, name = '', turnCredentialsUrl = '' }, storage) {
	const store = getStorage(storage);
	const value = { origin, name, turnCredentialsUrl };
	if (store) {
		try {
			store.setItem(CUSTOM_SERVER_KEY, JSON.stringify(value));
		} catch {
			// quota / private mode
		}
	}
	return value;
}

export function clearCustomServer(storage) {
	const store = getStorage(storage);
	if (!store) return;
	try {
		store.removeItem(CUSTOM_SERVER_KEY);
	} catch {
		// ignore
	}
}

// Адрес выдачи TURN-кредов с учётом выбранного «другого сервера». Выбран свой —
// только его адрес (или пусто), иначе — config.json этого сайта.
export function effectiveTurnCredentialsUrl(storage) {
	const custom = readCustomServer(storage);
	if (custom) return custom.turnCredentialsUrl;
	return getRuntimeConfig().turnCredentialsUrl ?? '';
}

// Этап 6 (TZ-cicd-hardening) — временные TURN-креды с officiального
// эндпоинта (agent/cmd/turncreds-server), НЕ статический пароль из сборки.
// Кэш в памяти до expiry-60с — вкладка живёт часами, повторный fetch на
// КАЖДЫЙ звонок не нужен, пока креды ещё не протухли.
let cachedTurnCreds = null; // { iceServers, expiryMs } | null
let lastTurnStatus = "not-configured"; // "ok" | "unavailable" | "not-configured" | "no-key"
let turnFailedUntilMs = 0;
const TURN_NEGATIVE_CACHE_MS = 45000;
const TURN_FETCH_TIMEOUT_MS = 3000;

export function getLastTurnStatus() {
	return lastTurnStatus;
}

// Без пароля и username. Для экрана «Свой сервер»: какие URI этот клиент
// реально положит в RTCPeerConnection. Пустой uris — креды ещё не брали или сбой.
export function getSelfHostedTurnSnapshot() {
	const uris = [];
	for (const server of cachedTurnCreds?.iceServers ?? []) {
		const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
		for (const url of urls) {
			if (typeof url === "string" && /^turns?:/i.test(url) && !uris.includes(url)) uris.push(url);
		}
	}
	return { active: selfHostedTurnActive(), status: lastTurnStatus, uris };
}

export function resetTurnCredentialsCache() {
	cachedTurnCreds = null;
	turnFailedUntilMs = 0;
}

// Сопряжение «Свой сервер» этой сборки. Старая запись без ownTurn сюда не
// попадает: клиент до этой задачи креды агента не спрашивал, и уже сопряжённый
// человек переключается, только когда вставит пейринг-код ещё раз.
let selfHostedTurnPairing = null;

function selfHostedTurnKey(pairing) {
	if (!pairing || pairing.ownTurn !== true) return "";
	if (typeof pairing.host !== "string" || !pairing.host) return "";
	if (typeof pairing.port !== "number" || !Number.isFinite(pairing.port)) return "";
	if (typeof pairing.token !== "string" || !pairing.token) return "";
	return pairing.host + "\n" + pairing.port + "\n" + pairing.token;
}

export function setSelfHostedTurnPairing(pairing) {
	const key = selfHostedTurnKey(pairing);
	const next = key
		? { host: pairing.host, port: pairing.port, token: pairing.token, ownTurn: true }
		: null;
	const prevKey = selfHostedTurnKey(selfHostedTurnPairing);
	selfHostedTurnPairing = next;
	if (prevKey !== key) resetTurnCredentialsCache();
}

export function selfHostedTurnActive() {
	return selfHostedTurnPairing !== null;
}

// Хост своего TURN для сверки с url выбранного relay-кандидата. Токен не отдаёт.
export function selfHostedTurnHost() {
	return selfHostedTurnPairing?.host ?? "";
}

// TZ-diag-trace.md §2.1 — чистый геттер поверх уже существующего кэша, НЕ
// повторный запрос кредов. Возвращает null, если кредов ещё/уже нет в кэше.
export function getCachedTurnCredsExpiry() {
	return cachedTurnCreds?.expiryMs ?? null;
}

// TZ-recovery-policy.md §2.3 — "если до истечения осталось меньше половины
// TTL — запросить новые": доля, не абсолютное время, чтобы работать
// одинаково для дефолтного TTL (3600с) и для тестового/настроенного любой
// длины. false, если кредов ещё нет в кэше вообще — это не "протухли", а
// "не запрашивались", вызывающая сторона (fetchTurnCredentials) сама решит.
export function isTurnCredsStale(now = Date.now(), thresholdFraction = 0.5) {
	if (!cachedTurnCreds) return false;
	const totalMs = cachedTurnCreds.expiryMs - cachedTurnCreds.issuedAtMs;
	if (totalMs <= 0) return false;
	const remainingMs = cachedTurnCreds.expiryMs - now;
	return remainingMs <= totalMs * thresholdFraction;
}

// Возвращает массив RTCIceServer (только TURN-записи, по одной на uri) или
// null при любой ошибке (сеть/таймаут/битый ответ/эндпоинт не настроен) —
// вызывающая сторона (resolveCallIceServers) отвечает за откат на STUN-only.
let turnAuthKey = null;

const turnAuthKeyListeners = new Set();

// Ключ сеанса. Без него эндпоинт учёток TURN отвечает 401 (NIP-98), поэтому
// без ключа запрос не уходит вовсе (fetchTurnCredentials). Ключ появляется
// только в конце connect() (transport.js → configureCallRuntime), а панель
// статуса сервисов монтируется раньше — она подписывается и перепроверяет
// TURN сразу, как ключ пришёл (onTurnAuthKeyChange).
export function setTurnAuthKey(key) {
	const next = key || null;
	const changed = next !== turnAuthKey;
	turnAuthKey = next;
	resetTurnCredentialsCache();
	if (!changed) return;
	for (const fn of turnAuthKeyListeners) {
		try {
			fn(!!next);
		} catch {
			// подписчик не должен ломать вход
		}
	}
}

export function hasTurnAuthKey() {
	return !!turnAuthKey;
}

export function onTurnAuthKeyChange(fn) {
	turnAuthKeyListeners.add(fn);
	return () => turnAuthKeyListeners.delete(fn);
}

function turnAuthHeader(url, privateKey) {
	const event = sign({
		kind: 27235,
		created_at: Math.floor(Date.now() / 1000),
		content: "",
		tags: [["u", url], ["method", "GET"]],
	}, privateKey);
	const json = JSON.stringify(event);
	const base64 = typeof btoa === "undefined" ? Buffer.from(json, "utf8").toString("base64") : btoa(json);
	return "Nostr " + base64;
}

function absoluteRequestUrl(url) {
	try {
		const base = typeof location !== "undefined" ? location.href : undefined;
		return new URL(url, base).href;
	} catch {
		return url;
	}
}

export async function fetchTurnCredentials(url, options = {}) {
	const now = options.now ?? Date.now();
	if (cachedTurnCreds && now < cachedTurnCreds.expiryMs) {
		return cachedTurnCreds.iceServers;
	}
	if (now < turnFailedUntilMs) return null;
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	if (!url || typeof fetchImpl !== 'function') return null;
	// Без ключа сервер всё равно ответит 401: не бьём сеть и не ставим
	// отрицательный кэш — иначе ранняя проба (до конца входа) запирала бы
	// TURN на 45с уже после того, как ключ появился.
	const privateKey = options.privateKey ?? turnAuthKey;
	if (!privateKey) return null;
	const timeoutMs = options.timeoutMs ?? TURN_FETCH_TIMEOUT_MS;
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error('fetchTurnCredentials: таймаут')), timeoutMs);
	});
	try {
		const signedUrl = absoluteRequestUrl(url);
		const headers = { Authorization: turnAuthHeader(signedUrl, privateKey) };
		const res = await Promise.race([fetchImpl(url, { cache: 'no-store', headers }), timeout]);
		if (!res || !res.ok) {
			turnFailedUntilMs = now + TURN_NEGATIVE_CACHE_MS;
			return null;
		}
		const data = await res.json();
		if (!data || typeof data.username !== 'string' || typeof data.credential !== 'string' || !Array.isArray(data.uris)) {
			turnFailedUntilMs = now + TURN_NEGATIVE_CACHE_MS;
			return null;
		}
		const iceServers = data.uris
			.filter((u) => typeof u === 'string' && u)
			.map((urls) => ({ urls, username: data.username, credential: data.credential }));
		if (iceServers.length === 0) {
			turnFailedUntilMs = now + TURN_NEGATIVE_CACHE_MS;
			return null;
		}
		turnFailedUntilMs = 0;
		const ttlSeconds = typeof data.ttl === 'number' && data.ttl > 60 ? data.ttl : 3600;
		cachedTurnCreds = { iceServers, expiryMs: now + (ttlSeconds - 60) * 1000, issuedAtMs: now };
		return iceServers;
	} catch {
		turnFailedUntilMs = now + TURN_NEGATIVE_CACHE_MS;
		return null;
	} finally {
		clearTimeout(timer);
	}
}

// Живая проверка (прод, 2026-09-06) — RTCPeerConnection синхронно бросает
// InvalidAccessError, если ХОТЬ ОДНА запись со схемой turn:/turns: не несёт
// username+credential (спека WebRTC, не баг браузера) — падает КОНСТРУКТОР,
// весь массив целиком, не только эта запись. baseIce (config.json, этап 6)
// содержит turn: без кредов НАРОЧНО — креды не в бандле. Раньше эта функция
// только стирала credential-поля, оставляя схему turn: как есть, и ронять
// каждый ensurePc()/RTCPeerConnection — по факту ВСЕ звонки на проде.
// Фикс — выкидывать turn:/turns: целиком (не просто снимать креды): свежие
// с кредами добавляются отдельно (resolveCallIceServers), а без них корректный
// STUN-only фолбэк — это то, что uris в TURN-схеме вообще отсутствуют.
function stripIceCredentials(list) {
	return list
		.filter((s) => {
			const urls = Array.isArray(s.urls) ? s.urls : s.urls ? [s.urls] : [];
			return !urls.some((u) => typeof u === 'string' && /^turns?:/i.test(u));
		})
		.map((s) => ({ urls: s.urls }));
}

// turns: на голый IP — самоподписанный сертификат coturn. Браузер и Android
// его не принимают. turn: (UDP/TCP) и turns: с именем хоста оставляем.
function iceUriHost(uri) {
	const rest = uri.replace(/^turns?:/i, "");
	const noQuery = rest.split("?")[0];
	if (noQuery.startsWith("[")) {
		const end = noQuery.indexOf("]");
		return end > 1 ? noQuery.slice(1, end) : "";
	}
	return noQuery.split(":")[0];
}

function isRawIpHost(host) {
	if (!host) return false;
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
	return host.includes(":");
}

function iceServersFromAgentBody(data) {
	if (!data || typeof data.username !== "string" || !data.username) return null;
	const credential = typeof data.credential === "string" ? data.credential : data.password;
	if (typeof credential !== "string" || !credential || !Array.isArray(data.uris)) return null;
	const iceServers = data.uris
		.filter((u) => typeof u === "string" && u)
		.filter((u) => {
			if (/^turn:/i.test(u)) return true;
			if (!/^turns:/i.test(u)) return false;
			return !isRawIpHost(iceUriHost(u));
		})
		.map((urls) => ({ urls, username: data.username, credential }));
	return iceServers.length ? iceServers : null;
}

async function fetchAgentTurnIce(pairing, options) {
	const now = options.now ?? Date.now();
	if (cachedTurnCreds && now < cachedTurnCreds.expiryMs) return cachedTurnCreds.iceServers;
	if (now < turnFailedUntilMs) return null;
	const timeoutMs = options.timeoutMs ?? TURN_FETCH_TIMEOUT_MS;
	let timer;
	try {
		const data = await Promise.race([
			fetchAgentTurnCredentials(pairing, { fetchImpl: options.fetchImpl }),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("fetchAgentTurnIce: таймаут")), timeoutMs);
			}),
		]);
		const iceServers = iceServersFromAgentBody(data);
		if (!iceServers) {
			turnFailedUntilMs = now + TURN_NEGATIVE_CACHE_MS;
			return null;
		}
		turnFailedUntilMs = 0;
		const ttlSeconds = typeof data.ttl === "number" && data.ttl > 60 ? data.ttl : 3600;
		cachedTurnCreds = { iceServers, expiryMs: now + (ttlSeconds - 60) * 1000, issuedAtMs: now };
		return iceServers;
	} catch {
		turnFailedUntilMs = now + TURN_NEGATIVE_CACHE_MS;
		return null;
	} finally {
		clearTimeout(timer);
	}
}

// Общая точка для call.js и quick.jsx (Rooms/mesh) — единственное место,
// где собирается iceServers для НОВОГО RTCPeerConnection (не кэшируется на
// уровне сессии/звонка выше media-controller.js — там уже дожидается свежих
// кредов перед КАЖДЫМ pc, см. media-controller.js/resolveIceServers).
// Пока есть сопряжение этой сборки, официальный turnCredentialsUrl не
// используется: креды берёт агент по Bearer-токену пейринга.
// turnCredentialsUrl отсутствует (self-host/LAN, config.json без него) —
// прежнее поведение: iceServers из bootstrap/build-time дефолта как есть.
export function iceServersFromResolved(resolved) {
	if (Array.isArray(resolved)) return resolved;
	if (resolved && Array.isArray(resolved.iceServers)) return resolved.iceServers;
	return [];
}

async function resolveSelfHostedCallIce(pairing, options, took) {
	const boot = readBootstrapEndpoints();
	const baseIce = boot.iceServers.length ? boot.iceServers : BUILD_DEFAULT_ICE_SERVERS;
	if (options.forceRefresh) {
		cachedTurnCreds = null;
		turnFailedUntilMs = 0;
	} else if (options.refreshIfStale && isTurnCredsStale(options.now)) {
		resetTurnCredentialsCache();
	}
	const turnServers = await fetchAgentTurnIce(pairing, options);
	if (!turnServers) {
		lastTurnStatus = "unavailable";
		logWarn("TURN: креды своего сервера недоступны, только STUN", { key: "bootLog.turnNoCreds" });
		const iceServers = stripIceCredentials(baseIce);
		return { iceServers, turn: "unavailable", urlCount: iceServers.length, tookMs: took() };
	}
	lastTurnStatus = "ok";
	const iceServers = [...stripIceCredentials(baseIce), ...turnServers];
	return { iceServers, turn: "ok", urlCount: iceServers.length, tookMs: took() };
}

export async function resolveCallIceServers(options = {}) {
	const started = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
	const took = () => Math.round((typeof performance !== "undefined" && performance.now ? performance.now() : Date.now()) - started);
	if (selfHostedTurnPairing) return resolveSelfHostedCallIce(selfHostedTurnPairing, options, took);
	// Звонок/комната может начаться раньше, чем кто-то загрузил config.json
	// (гость по ссылке-приглашению — мимо главной) — без него не узнать
	// turnCredentialsUrl, и TURN ушёл бы без кредов. Один раз, дальше из кэша.
	if (!effectiveTurnCredentialsUrl() && !readCustomServer()) await ensureRuntimeConfig(options.configLoad);
	const boot = readBootstrapEndpoints();
	const baseIce = boot.iceServers.length ? boot.iceServers : BUILD_DEFAULT_ICE_SERVERS;
	const turnCredentialsUrl = effectiveTurnCredentialsUrl();
	if (!turnCredentialsUrl) {
		lastTurnStatus = "not-configured";
		return { iceServers: baseIce, turn: "not-configured", urlCount: baseIce.length, tookMs: took() };
	}
	// TZ-recovery-policy.md §2.3 — вызывается media-controller.js's doIceRestart
	// перед КАЖДОЙ попыткой рестарта: если больше половины TTL уже прошло,
	// сбросить кэш и запросить свежие креды, а не ждать полного истечения.
	// Пустой сбор ICE: кэш «креды ещё живы» или отрицательный кэш 45 с
	// оставляли бы вторую попытку с тем же ответом. forceRefresh бьёт оба.
	if (options.forceRefresh) {
		cachedTurnCreds = null;
		turnFailedUntilMs = 0;
	} else if (options.refreshIfStale && isTurnCredsStale(options.now)) {
		resetTurnCredentialsCache();
	}
	if (!(options.privateKey ?? turnAuthKey) && !(cachedTurnCreds && (options.now ?? Date.now()) < cachedTurnCreds.expiryMs)) {
		// До входа/разблокировки: TURN не «сломан», а ещё не может быть
		// запрошен. Звонить в этот момент всё равно нечем — STUN-only.
		lastTurnStatus = "no-key";
		const iceServers = stripIceCredentials(baseIce);
		return { iceServers, turn: "no-key", urlCount: iceServers.length, tookMs: took() };
	}
	const turnServers = await fetchTurnCredentials(turnCredentialsUrl, options);
	if (!turnServers) {
		lastTurnStatus = "unavailable";
		logWarn('TURN: креды недоступны, только STUN', { key: 'bootLog.turnNoCreds' });
		const iceServers = stripIceCredentials(baseIce);
		return { iceServers, turn: "unavailable", urlCount: iceServers.length, tookMs: took() };
	}
	lastTurnStatus = "ok";
	const iceServers = [...stripIceCredentials(baseIce), ...turnServers];
	return { iceServers, turn: "ok", urlCount: iceServers.length, tookMs: took() };
}
