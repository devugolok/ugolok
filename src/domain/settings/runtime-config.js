// Этап 4A (TZ-cicd-hardening) — рантайм-чтение config.json: deploy-env.sh
// пишет dist/config.json при каждой выкладке, но раньше клиент его не
// загружал вовсе (docs/config.md фиксировал это как допустимое временное
// состояние). Этот модуль отвечает только за слой config.json — localStorage
// разбирает bootstrap-endpoints.js, он же подмешивает результат отсюда как
// свой фолбэк перед build-time дефолтом (docs/config.md, "Приоритет слоёв").
//
// Любая ошибка (сеть, 404, битый JSON, таймаут) -> {} — вызывающая сторона
// откатывается на build-time дефолт, приложение не падает и не виснет.
import { parseRelayUrl, parseBlossomUrl, parseIceUrl } from "./bootstrap-endpoints.js";
import { sanitizeCandidateMap } from "../../core/transport/endpoint-candidates.js";
import { BUILD_CONFIG_AUDIENCE, BUILD_CONFIG_MIRRORS, BUILD_CONFIG_MODE } from "../../config.js";
import { getEmbeddedKeys } from "./config-keys.js";
import { loadSignedConfig } from "./config-load.js";

const TIMEOUT_MS = 4000;

let cached = {};
// Откуда взят config и в каком он состоянии — для диагностики («Конфиг»): getRuntimeConfigMeta().
let meta = { signed: false, mode: BUILD_CONFIG_MODE, source: "none", status: "none", attempts: [] };
const metaListeners = new Set();
// Был ли уже хоть один loadRuntimeConfig() (удачный или нет) — для
// ensureRuntimeConfig(): пустой cached сам по себе не отличает "не грузили"
// от "грузили, а config.json нет" (свой сервер без него).
// Поднимается только когда попытка закончилась. Иначе второй вызов
// в середине fetch видит флаг и получает {}.
let loaded = false;
let pending = null;

// config.json приходит с того же сайта. Схема не http(s) (javascript:, file:)
// и логин в URL сюда не проходят: клиент потом сам ходит по этим адресам
// за TURN-кредами и регистрацией push.
function publicHttpUrl(raw) {
	if (typeof raw !== "string") return "";
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 2048) return "";
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "https:" && url.protocol !== "http:") return "";
		if (url.username || url.password) return "";
		return trimmed;
	} catch {
		return "";
	}
}

// deploy-env.sh пишет turnCredentialsUrl как "/api/turn-credentials" — тот же
// origin, что и страница. Абсолютный URL тут не обязателен. Протокол-относительный
// "//чужой" и схемы javascript:/file: не проходят.
function sameOriginPath(raw) {
	if (typeof raw !== "string") return "";
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 2048) return "";
	if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return "";
	if (trimmed.includes("\\") || trimmed.includes("://") || /[\s\u0000]/.test(trimmed)) return "";
	return trimmed;
}

// Нативные оболочки (Capacitor/Tauri) живут на своём origin — относительный путь
// "/api/turn-credentials" там резолвится в https://localhost/... и подпись NIP-98
// уходит не на тот URL (401 url-mismatch, а TURN-кредов нет). Для них нужен
// абсолютный адрес; пришёл относительный — предупреждаем и берём официальный
// (тот же, что deploy/config.native-prod.json).
export const OFFICIAL_TURN_CREDENTIALS_URL = "https://ugolok.tech/api/turn-credentials";
const NATIVE_ORIGINS = new Set(["https://localhost", "capacitor://localhost", "tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]);

export function isNativeOrigin(origin = typeof location !== "undefined" ? location.origin : "") {
	return NATIVE_ORIGINS.has(origin);
}

let warnedRelativeTurnUrl = false;
export function nativeSafeTurnCredentialsUrl(url, { origin, warn = (...a) => console.warn(...a) } = {}) {
	if (!url || !url.startsWith("/")) return url;
	if (!isNativeOrigin(origin)) return url;
	if (!warnedRelativeTurnUrl) {
		warnedRelativeTurnUrl = true;
		warn("runtime-config: относительный turnCredentialsUrl в нативной сборке, беру " + OFFICIAL_TURN_CREDENTIALS_URL, url);
	}
	return OFFICIAL_TURN_CREDENTIALS_URL;
}

function parseUrlList(raw, parseOne) {
	if (!Array.isArray(raw)) return undefined;
	const out = raw.map(parseOne).filter((u) => typeof u === "string");
	return out.length > 0 ? out : undefined;
}

function parseIceServerList(raw) {
	if (!Array.isArray(raw)) return undefined;
	const out = [];
	for (const entry of raw) {
		if (!entry || typeof entry.urls !== "string") continue;
		const parsed = parseIceUrl(entry.urls);
		if (!parsed) continue;
		const server = { urls: parsed.urls };
		if (typeof entry.username === "string") server.username = entry.username;
		else if (parsed.username) server.username = parsed.username;
		if (typeof entry.credential === "string") server.credential = entry.credential;
		else if (parsed.credential) server.credential = parsed.credential;
		out.push(server);
	}
	return out.length > 0 ? out : undefined;
}

// Единственное место схемы config.json на клиенте (deploy/config.example.json
// — тот же контракт на стороне деплоя). Поля-мусор/неизвестного типа просто
// не попадают в результат — не бросаем, невалидный config.json не хуже
// отсутствующего.
export function validateRuntimeConfig(raw) {
	if (!raw || typeof raw !== "object") return {};
	const out = {};
	if (typeof raw.instanceName === "string" && raw.instanceName) out.instanceName = raw.instanceName;
	const relays = parseUrlList(raw.relays, parseRelayUrl);
	if (relays) out.relays = relays;
	const bootstrapRelays = parseUrlList(raw.bootstrapRelays, parseRelayUrl);
	if (bootstrapRelays) out.bootstrapRelays = bootstrapRelays;
	const blossomServers = parseUrlList(raw.blossomServers, parseBlossomUrl);
	if (blossomServers) out.blossomServers = blossomServers;
	// relayCandidates — запасные адреса того же relay: { "wss://relay…": ["wss://relay…:8443"] }.
	// Канонический адрес остаётся логическим (AUTH, курсоры, UI), кандидаты — только транспорт.
	const relayCandidates = sanitizeCandidateMap(raw.relayCandidates);
	if (Object.keys(relayCandidates).length > 0) out.relayCandidates = relayCandidates;
	const iceServers = parseIceServerList(raw.iceServers);
	if (iceServers) out.iceServers = iceServers;
	// turnCredentialsUrl — этап 6, здесь только пропускаем как строку без
	// дальнейшей интерпретации (потребитель появится там же).
	const turnCredentialsUrl = nativeSafeTurnCredentialsUrl(publicHttpUrl(raw.turnCredentialsUrl) || sameOriginPath(raw.turnCredentialsUrl));
	if (turnCredentialsUrl) out.turnCredentialsUrl = turnCredentialsUrl;
	// pushBridge — Э-PUSH П1.3 «Обнаружение»: базовый внешний URL моста push
	// (deploy/island/push-bridge.env.example: PUSH_REGISTER_URL без "/register",
	// PUSH_PUBLIC_TOPIC_PREFIX). Тот же приём, что turnCredentialsUrl — просто
	// строка без интерпретации здесь, потребитель (платформенный адаптер push,
	// П3) появится позже. Поля нет / остров без push (ИП6) → функция push
	// недоступна в интерфейсе — П0.3/П1.4 «по умолчанию выключен».
	const pushBridge = publicHttpUrl(raw.pushBridge);
	if (pushBridge) out.pushBridge = pushBridge;
	// AUDIT-EGOROD: явное разрешение слать события на inbox-relay ПОЛУЧАТЕЛЯ (чужие
	// серверы). По умолчанию выключено — см. dm-relay-list.js::selectInboxRelays.
	if (raw.allowForeignInboxRelays === true) out.allowForeignInboxRelays = true;
	// NAY-109 — pubkey того, кто поставил Уголок на этот VPS. Пусто или не 64-hex:
	// канал «Проблемы и решения» не создаётся. Не секрет (это публичный ключ).
	if (typeof raw.adminPubkey === "string" && /^[0-9a-f]{64}$/i.test(raw.adminPubkey.trim())) {
		out.adminPubkey = raw.adminPubkey.trim().toLowerCase();
	}
	return out;
}

// Синхронный доступ к последнему успешно загруженному (или ещё не
// загруженному — {}) config.json. loadRuntimeConfig() должен быть
// дождан ДО первого чтения, иначе этот геттер честно вернёт {} и
// вызывающая сторона откатится на build-time дефолт (см. transport.js).
export function getRuntimeConfig() {
	return cached;
}

export function resetRuntimeConfig() {
	cached = {};
	loaded = false;
	pending = null;
	setMeta({ signed: false, mode: BUILD_CONFIG_MODE, source: "none", status: "none", attempts: [] });
}

export function getRuntimeConfigMeta() {
	return meta;
}

function setMeta(next) {
	meta = next;
	for (const fn of metaListeners) {
		try {
			fn(meta);
		} catch {
			// подписчик не должен ломать загрузку
		}
	}
}

export function onRuntimeConfigMeta(fn) {
	metaListeners.add(fn);
	return () => metaListeners.delete(fn);
}

// Загрузить config.json, если его ещё никто не грузил. Найдено живой проверкой
// (2026-10-10): гость, открывший ссылку-приглашение, попадает в комнату мимо
// главной, а config.json до входа загружал только виджет адресов на главной —
// без turnCredentialsUrl в RTCPeerConnection уходил голый turn: без кредов,
// конструктор бросал InvalidAccessError, и голос вечно "соединялся".
export async function ensureRuntimeConfig(options) {
	if (loaded) return cached;
	return loadRuntimeConfig(options);
}

export function loadRuntimeConfig(options) {
	if (pending) return pending;
	pending = readRuntimeConfig(options).finally(() => {
		pending = null;
	});
	return pending;
}

// «./config.signed.json» → абсолютный адрес страницы: fetch сам понимает относительный, а проверка схемы
// в config-fetch (isAllowedConfigUrl) — нет, и свой origin молча отвергался как «insecure».
export function resolveConfigUrl(url, base = typeof location !== "undefined" ? location.href : undefined) {
	try {
		return new URL(url, base).href;
	} catch {
		return url;
	}
}

function defaultAudience(native) {
	if (BUILD_CONFIG_AUDIENCE) return BUILD_CONFIG_AUDIENCE;
	if (native) return "ugolok.tech";
	return typeof location !== "undefined" ? location.hostname : "";
}

// Подписанный слой включается только при наличии настоящих вшитых ключей (config-keys.js) —
// без них (self-host, dev, заглушки) всё работает как раньше: один плоский config.json.
async function readRuntimeConfig(options = {}) {
	const keys = options.keys ?? getEmbeddedKeys();
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const mode = options.mode ?? BUILD_CONFIG_MODE;
	if (keys.length === 0 || options.signed === false || typeof fetchImpl !== "function") {
		const flat = await readFlatConfig({ ...options, fetchImpl });
		setMeta({ signed: false, mode, source: Object.keys(flat).length ? "flat" : "none", status: Object.keys(flat).length ? "ok" : "none", attempts: [] });
		loaded = true;
		return (cached = flat);
	}
	const native = options.native ?? isNativeOrigin();
	const flatUrl = options.url ?? "./config.json";
	let outcome;
	try {
		outcome = await loadSignedConfig({
			keys,
			storage: options.storage,
			fetchImpl,
			now: options.now,
			audience: options.audience ?? defaultAudience(native),
			mode,
			native,
			signedUrl: resolveConfigUrl(options.signedUrl ?? flatUrl.replace(/config\.json$/, "config.signed.json")),
			buildMirrors: options.mirrors ?? BUILD_CONFIG_MIRRORS,
			force: options.force === true,
			staggerMs: options.staggerMs,
			totalTimeoutMs: options.totalTimeoutMs,
			background: options.background,
			onMeta: (m) => setMeta({ ...meta, ...m }),
		});
	} catch (err) {
		outcome = { config: null, flat: mode !== "strict", meta: { signed: true, mode, source: "none", status: "error", attempts: [{ host: "", reason: String(err?.message ?? err) }] } };
	}
	let result = {};
	let finalMeta = outcome.meta;
	if (outcome.config) result = validateRuntimeConfig(outcome.config);
	else if (outcome.flat) {
		result = await readFlatConfig({ ...options, fetchImpl, timeoutMs: Math.min(options.timeoutMs ?? TIMEOUT_MS, 2000) });
		finalMeta = { ...outcome.meta, source: Object.keys(result).length ? "flat" : "none", status: outcome.meta.status === "error" ? "error" : Object.keys(result).length ? "ok" : "none" };
	}
	setMeta(finalMeta);
	loaded = true;
	return (cached = result);
}

async function readFlatConfig({ fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, url = "./config.json" } = {}) {
	if (typeof fetchImpl !== "function") return {};
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error("runtime-config: таймаут")), timeoutMs);
	});
	try {
		const res = await Promise.race([fetchImpl(url, { cache: "no-store" }), timeout]);
		if (!res || !res.ok) return {};
		const raw = await res.json();
		return validateRuntimeConfig(raw);
	} catch {
		return {};
	} finally {
		clearTimeout(timer);
	}
}

// Кнопка «Обновить конфиг» в диагностике: игнорирует свежесть кэша, идёт в сеть. Новый config
// вступает в силу при следующем запуске — уже открытые соединения не перестраиваем.
export async function refreshRuntimeConfig(options = {}) {
	const before = meta.seq;
	await loadRuntimeConfig({ ...options, force: true });
	if (meta.signed && meta.seq !== before) setMeta({ ...meta, pendingRestart: true });
	return meta;
}
