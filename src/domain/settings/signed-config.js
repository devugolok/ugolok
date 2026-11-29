// Подписанный config (шаг 2 плана «обход блокировок»). Чистая логика: разбор конверта,
// проверка подписи Ed25519, срока, «для кого», анти-отката. Ни сети, ни хранилища.
//
// Конверт: { v:1, payload:"<base64url(UTF-8 JSON)>", sigs:[{kid, alg:"Ed25519", sig:"<base64url>"}] }.
// Подпись считается над SIGN_DOMAIN + СЫРЫЕ байты payload — никакой канонизации JSON.
// Сам payload: { format:1, audience, seq, issuedAt, expiresAt (секунды Unix), config, configMirrors, revokedKids }.
//
// Результат verifySignedConfig — { ok:true, config, meta } или { ok:false, reason }, где reason:
// bad-format | bad-sig | no-key | audience | too-new | rollback | expired.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const SIGN_DOMAIN = "ugolok-config-v1\n";
export const MAX_ENVELOPE_BYTES = 64 * 1024;
export const GRACE_MS = 30 * 24 * 3600 * 1000;
export const MAX_FUTURE_ISSUED_MS = 24 * 3600 * 1000;
const MAX_MIRRORS = 5;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function bytesToHex(bytes) {
	let out = "";
	for (const b of bytes) out += b.toString(16).padStart(2, "0");
	return out;
}

export function hexToBytes(hex) {
	if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("hex");
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

export function b64urlEncode(bytes) {
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Строго: только алфавит base64url, без паддинга и пробелов. Иначе бросает.
export function b64urlDecode(text) {
	if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new Error("base64url");
	const std = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
	const bin = atob(std);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

// Идентификатор ключа: первые 8 hex-символов sha256 от сырых 32 байт публичного ключа.
export function kidOf(pubBytes) {
	return bytesToHex(sha256(pubBytes)).slice(0, 8);
}

export function signingBytes(payloadBytes) {
	const domain = textEncoder.encode(SIGN_DOMAIN);
	const out = new Uint8Array(domain.length + payloadBytes.length);
	out.set(domain, 0);
	out.set(payloadBytes, domain.length);
	return out;
}

// Ed25519: сначала WebCrypto, при отсутствии/ошибке — noble. Ответ «подпись не сходится» от WebCrypto
// окончательный (не пробуем noble «на всякий случай»): оба пути обязаны давать одно и то же
// (tests/signed-config.test.js сверяет их на одних векторах).
export async function verifyEd25519(pub, sig, msg, { forceNoble = false, subtle = globalThis.crypto?.subtle } = {}) {
	if (!forceNoble && subtle?.importKey && subtle?.verify) {
		try {
			const key = await subtle.importKey("raw", pub, { name: "Ed25519" }, false, ["verify"]);
			return (await subtle.verify({ name: "Ed25519" }, key, sig, msg)) === true;
		} catch {
			// NotSupportedError / OperationError в старых WebView — идём в noble.
		}
	}
	try {
		return ed25519.verify(sig, msg, pub);
	} catch {
		return false;
	}
}

export function parseEnvelope(text) {
	if (typeof text !== "string" || text.length === 0 || text.length > MAX_ENVELOPE_BYTES) return null;
	let env;
	try {
		env = JSON.parse(text);
	} catch {
		return null;
	}
	if (!env || typeof env !== "object" || env.v !== 1 || typeof env.payload !== "string" || !Array.isArray(env.sigs)) return null;
	const sigs = [];
	for (const s of env.sigs.slice(0, 4)) {
		if (!s || typeof s.kid !== "string" || typeof s.sig !== "string" || s.alg !== "Ed25519") continue;
		sigs.push({ kid: s.kid, sig: s.sig });
	}
	if (sigs.length === 0) return null;
	return { payload: env.payload, sigs };
}

function httpsMirrors(list) {
	if (!Array.isArray(list)) return [];
	const out = [];
	for (const raw of list) {
		if (typeof raw !== "string" || raw.length > 2048) continue;
		try {
			const u = new URL(raw);
			if (u.protocol !== "https:" || u.username || u.password) continue;
			if (!out.includes(u.href)) out.push(u.href);
		} catch {
			// не URL — пропускаем
		}
		if (out.length >= MAX_MIRRORS) break;
	}
	return out;
}

function isSec(n) {
	return typeof n === "number" && Number.isFinite(n) && n > 0 && n < 1e11;
}

// keys: [{ kid, role: "primary"|"backup", pub: Uint8Array }]
// now — мс, УЖЕ с высокой отметкой времени (config-cache.effectiveNow).
export async function verifySignedConfig(text, { keys = [], now = Date.now(), lastSeq = 0, audience = "", revoked = [], graceMs = GRACE_MS, forceNoble = false, subtle } = {}) {
	const env = parseEnvelope(text);
	if (!env) return { ok: false, reason: "bad-format" };
	let payloadBytes;
	try {
		payloadBytes = b64urlDecode(env.payload);
	} catch {
		return { ok: false, reason: "bad-format" };
	}
	const usable = keys.filter((k) => !revoked.includes(k.kid));
	if (usable.length === 0) return { ok: false, reason: "no-key" };
	const msg = signingBytes(payloadBytes);
	const goodKids = [];
	let known = false;
	for (const s of env.sigs) {
		const key = usable.find((k) => k.kid === s.kid);
		if (!key) continue;
		known = true;
		let sigBytes;
		try {
			sigBytes = b64urlDecode(s.sig);
		} catch {
			continue;
		}
		if (sigBytes.length !== 64) continue;
		if (await verifyEd25519(key.pub, sigBytes, msg, { forceNoble, subtle })) goodKids.push(key.kid);
	}
	if (goodKids.length === 0) return { ok: false, reason: known ? "bad-sig" : "no-key" };

	let payload;
	try {
		payload = JSON.parse(textDecoder.decode(payloadBytes));
	} catch {
		return { ok: false, reason: "bad-format" };
	}
	if (!payload || typeof payload !== "object" || payload.format !== 1) return { ok: false, reason: "bad-format" };
	if (typeof payload.config !== "object" || payload.config === null || Array.isArray(payload.config)) return { ok: false, reason: "bad-format" };
	if (!Number.isInteger(payload.seq) || payload.seq < 0 || !isSec(payload.issuedAt) || !isSec(payload.expiresAt) || payload.expiresAt <= payload.issuedAt) {
		return { ok: false, reason: "bad-format" };
	}
	if (typeof payload.audience !== "string" || !payload.audience || (audience && payload.audience !== audience)) {
		return { ok: false, reason: "audience" };
	}
	if (payload.issuedAt * 1000 > now + MAX_FUTURE_ISSUED_MS) return { ok: false, reason: "too-new" };
	if (payload.seq < lastSeq) return { ok: false, reason: "rollback", seq: payload.seq };
	const expiresMs = payload.expiresAt * 1000;
	let stale = false;
	if (expiresMs <= now) {
		if (now > expiresMs + graceMs) return { ok: false, reason: "expired", expiresAt: payload.expiresAt };
		stale = true;
	}
	const signedByBackup = goodKids.some((kid) => usable.find((k) => k.kid === kid)?.role === "backup");
	const revokedKids = Array.isArray(payload.revokedKids)
		? payload.revokedKids.filter((k) => typeof k === "string" && /^[0-9a-f]{8}$/.test(k)).slice(0, 8)
		: [];
	return {
		ok: true,
		config: payload.config,
		meta: {
			seq: payload.seq,
			issuedAt: payload.issuedAt,
			expiresAt: payload.expiresAt,
			audience: payload.audience,
			kid: goodKids[0],
			kids: goodKids,
			stale,
			signedByBackup,
			mirrors: httpsMirrors(payload.configMirrors),
			revokedKids,
		},
	};
}
