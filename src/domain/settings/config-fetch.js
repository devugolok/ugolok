// Мульти-путевая загрузка config.signed.json («hedged»): свой origin стартует сразу; если за staggerMs
// нет валидного ответа (или он сбойнул) — параллельно стартуют зеркала. Побеждает первый ВАЛИДНЫЙ
// (подпись, срок, audience, seq ≥ lastSeq); остальные запросы отменяются. Зеркала не трогаются, пока
// свой origin отвечает: иначе каждый старт показывал бы IP пользователя GitHub/CDN.
//
// Каждый ответ: только https (http — лишь loopback для разработки/тестов; у origin допустимы ещё
// схемы нативных оболочек), не больше 64 КБ, cache:"no-store", credentials:"omit", редирект не уходит
// с допустимой схемы. Ответ-HTML (captive portal) даёт bad-format.
import { MAX_ENVELOPE_BYTES } from "./signed-config.js";

export const STAGGER_MS = 1500;
export const TOTAL_TIMEOUT_MS = 4000;
export const BOTH_VALID_WINDOW_MS = 300;

const NATIVE_PROTOCOLS = new Set(["capacitor:", "tauri:"]);

function isLoopbackHost(hostname) {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "tauri.localhost" || hostname.endsWith(".localhost");
}

export function isAllowedConfigUrl(href, { isOrigin = false } = {}) {
	let u;
	try {
		u = new URL(href);
	} catch {
		return false;
	}
	if (u.username || u.password) return false;
	if (u.protocol === "https:") return true;
	if (u.protocol === "http:") return isLoopbackHost(u.hostname);
	return isOrigin && NATIVE_PROTOCOLS.has(u.protocol);
}

async function readLimited(res) {
	const declared = Number(res.headers?.get?.("content-length"));
	if (Number.isFinite(declared) && declared > MAX_ENVELOPE_BYTES) throw new Error("too-large");
	const text = await res.text();
	if (text.length > MAX_ENVELOPE_BYTES) throw new Error("too-large");
	return text;
}

// Один источник → { ok:true, res (результат verify), text, source } | { ok:false, source, reason, absent? }
async function fetchOne(source, { fetchImpl, verify, signal, onDate }) {
	if (!isAllowedConfigUrl(source.url, { isOrigin: source.kind === "origin" })) return { ok: false, source, reason: "insecure" };
	let res;
	try {
		res = await fetchImpl(source.url, { cache: "no-store", credentials: "omit", redirect: "follow", signal, headers: { Accept: "application/json" } });
	} catch (err) {
		return { ok: false, source, reason: signal?.aborted ? "aborted" : "network", error: err };
	}
	if (!res || typeof res.text !== "function") return { ok: false, source, reason: "network" };
	if (res.url && !isAllowedConfigUrl(res.url, { isOrigin: source.kind === "origin" })) return { ok: false, source, reason: "insecure" };
	if (!res.ok) return { ok: false, source, reason: "http", status: res.status, absent: res.status === 404 || res.status === 410 };
	let text;
	try {
		text = await readLimited(res);
	} catch (err) {
		return { ok: false, source, reason: err.message === "too-large" ? "too-large" : signal?.aborted ? "aborted" : "network" };
	}
	if (source.kind === "origin") {
		const date = Date.parse(res.headers?.get?.("date") ?? "");
		if (Number.isFinite(date)) onDate?.(date);
	}
	const verdict = await verify(text, source);
	if (!verdict.ok) return { ok: false, source, reason: verdict.reason };
	return { ok: true, source, res: verdict, text };
}

// sources: [{ kind: "origin"|"mirror", url }] — origin первым.
// verify(text, source) → результат verifySignedConfig.
// Возвращает { ok:true, res, text, source, attempts } | { ok:false, attempts, originAbsent }.
export async function fetchSignedConfig({ sources, fetchImpl = globalThis.fetch, verify, onDate, staggerMs = STAGGER_MS, totalTimeoutMs = TOTAL_TIMEOUT_MS, bothWindowMs = BOTH_VALID_WINDOW_MS, signal } = {}) {
	const attempts = [];
	if (typeof fetchImpl !== "function" || !Array.isArray(sources) || sources.length === 0) return { ok: false, attempts, originAbsent: false };
	const controllers = new Map();
	const inflight = new Map();
	const timers = new Set();
	let finished = false;
	const after = (ms, fn) => {
		const t = setTimeout(fn, ms);
		timers.add(t);
		return t;
	};
	const origin = sources.filter((s) => s.kind === "origin");
	const mirrors = sources.filter((s) => s.kind !== "origin");

	return await new Promise((resolve) => {
		let pending = 0;
		let mirrorsStarted = false;
		let best = null;
		let bestTimer = null;
		const settle = () => {
			if (finished) return;
			finished = true;
			if (!best) for (const source of inflight.values()) attempts.push({ source, ok: false, reason: "timeout" });
			for (const t of timers) clearTimeout(t);
			for (const c of controllers.values()) c.abort();
			resolve(best ? { ok: true, res: best.res, text: best.text, source: best.source, attempts } : { ok: false, attempts, originAbsent: attempts.some((a) => a.source.kind === "origin" && a.absent) });
		};
		const startMirrors = () => {
			if (mirrorsStarted || finished) return;
			mirrorsStarted = true;
			for (const s of mirrors) start(s);
			if (pending === 0) settle();
		};
		const start = (source) => {
			const ctl = new AbortController();
			controllers.set(source.url, ctl);
			inflight.set(source.url, source);
			pending += 1;
			fetchOne(source, { fetchImpl, verify, signal: ctl.signal, onDate }).then((r) => {
				pending -= 1;
				inflight.delete(source.url);
				if (finished) return;
				if (r.ok) {
					attempts.push({ source, ok: true, seq: r.res.meta.seq });
					if (!best || r.res.meta.seq > best.res.meta.seq) best = r;
					if (pending === 0) return settle();
					// второй валидный может прийти с большим seq — ждём его недолго
					if (!bestTimer) bestTimer = after(bothWindowMs, settle);
					return;
				}
				if (r.reason !== "aborted") attempts.push({ source, ok: false, reason: r.reason, status: r.status, absent: r.absent });
				if (best) {
					if (pending === 0) settle();
					return;
				}
				// свой origin сбойнул — зеркала сразу, не дожидаясь паузы
				if (source.kind === "origin") startMirrors();
				if (pending === 0 && (mirrorsStarted || mirrors.length === 0)) settle();
			});
		};
		after(totalTimeoutMs, settle);
		signal?.addEventListener?.("abort", settle, { once: true });
		if (signal?.aborted) return settle();
		if (origin.length === 0) return startMirrors();
		for (const s of origin) start(s);
		if (mirrors.length) after(staggerMs, startMirrors);
	});
}
