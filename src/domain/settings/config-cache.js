// «Последний хороший» подписанный config + защитные отметки в localStorage:
//   ugolok.signedConfig.v1 = { envelope, seq, verifiedAt, via }   — текст конверта как пришёл
//   ugolok.timeHigh.v1     = { t }                                 — высокая отметка времени (мс)
//   ugolok.revokedKids.v1  = ["kid", …]                            — ключи, отозванные подписью backup
// Хранилище недоступно или переполнено — молча работаем без кэша (каждый старт идёт в сеть).
import { verifySignedConfig } from "./signed-config.js";

export const CONFIG_CACHE_KEY = "ugolok.signedConfig.v1";
export const TIME_HIGH_KEY = "ugolok.timeHigh.v1";
export const REVOKED_KEY = "ugolok.revokedKids.v1";
export const FRESH_MS = 6 * 3600 * 1000;
const MAX_REVOKED = 8;

function store(storage) {
	if (storage) return storage;
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}

function readJson(storage, key) {
	try {
		const raw = store(storage)?.getItem(key);
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
}

function writeJson(storage, key, value) {
	try {
		store(storage)?.setItem(key, JSON.stringify(value));
		return true;
	} catch {
		return false;
	}
}

// Высокая отметка поднимается ТОЛЬКО от доверенных источников: принятый issuedAt и заголовок Date
// того же origin. Часы устройства её не поднимают — иначе однажды уехавшие вперёд часы
// «пережили» бы собственное исправление. Откат часов назад не воскрешает истёкший конфиг:
// «сейчас» = max(часы, отметка).
export function readTimeHigh(storage) {
	const v = readJson(storage, TIME_HIGH_KEY)?.t;
	return Number.isFinite(v) && v > 0 ? v : 0;
}

export function bumpTimeHigh(ms, storage) {
	if (!Number.isFinite(ms) || ms <= 0) return readTimeHigh(storage);
	const cur = readTimeHigh(storage);
	if (ms > cur) {
		writeJson(storage, TIME_HIGH_KEY, { t: Math.floor(ms) });
		return Math.floor(ms);
	}
	return cur;
}

export function effectiveNow(storage, now = Date.now()) {
	return Math.max(now, readTimeHigh(storage));
}

export function getRevoked(storage) {
	const list = readJson(storage, REVOKED_KEY);
	return Array.isArray(list) ? list.filter((k) => typeof k === "string" && /^[0-9a-f]{8}$/.test(k)).slice(0, MAX_REVOKED) : [];
}

// Отзыв действует, только если конфиг подписан ключом backup (проверено в verifySignedConfig → meta.signedByBackup).
// Сам backup-ключ отозвать нельзя: иначе подмена списка лишила бы нас единственного пути ротации.
export function addRevoked(kids, storage, protectedKids = []) {
	const cur = getRevoked(storage);
	let changed = false;
	for (const kid of kids) {
		if (!/^[0-9a-f]{8}$/.test(kid) || protectedKids.includes(kid) || cur.includes(kid)) continue;
		cur.push(kid);
		changed = true;
	}
	if (changed) writeJson(storage, REVOKED_KEY, cur.slice(-MAX_REVOKED));
	return getRevoked(storage);
}

export function readCache(storage) {
	const rec = readJson(storage, CONFIG_CACHE_KEY);
	if (!rec || typeof rec.envelope !== "string" || !Number.isInteger(rec.seq)) return null;
	return { envelope: rec.envelope, seq: rec.seq, verifiedAt: Number(rec.verifiedAt) || 0, via: typeof rec.via === "string" ? rec.via : "cache" };
}

export function lastSeq(storage) {
	return readCache(storage)?.seq ?? 0;
}

export function saveCache(text, meta, via, storage, now = Date.now()) {
	return writeJson(storage, CONFIG_CACHE_KEY, { envelope: text, seq: meta.seq, verifiedAt: now, via });
}

export function clearCache(storage) {
	try {
		store(storage)?.removeItem(CONFIG_CACHE_KEY);
	} catch {
		// не критично
	}
}

// Принять результат успешной проверки: сохранить, поднять отметку времени, запомнить отзыв.
export function commitVerified(text, res, via, storage, { keys = [], now = Date.now() } = {}) {
	saveCache(text, res.meta, via, storage, now);
	bumpTimeHigh(res.meta.issuedAt * 1000, storage);
	if (res.meta.signedByBackup && res.meta.revokedKids.length) {
		addRevoked(res.meta.revokedKids, storage, keys.filter((k) => k.role === "backup").map((k) => k.kid));
	}
}

// Кэш перепроверяется целиком: ключ могли отозвать, срок мог выйти за grace.
// Возвращает { res, via, verifiedAt, fresh } или null.
export async function loadCached({ keys, audience, storage, now = Date.now(), forceNoble, subtle } = {}) {
	const rec = readCache(storage);
	if (!rec) return null;
	const res = await verifySignedConfig(rec.envelope, { keys, now: effectiveNow(storage, now), lastSeq: 0, audience, revoked: getRevoked(storage), forceNoble, subtle });
	if (!res.ok) return null;
	return { res, via: rec.via, verifiedAt: rec.verifiedAt, fresh: !res.meta.stale && now - rec.verifiedAt < FRESH_MS && now >= rec.verifiedAt, text: rec.envelope };
}
