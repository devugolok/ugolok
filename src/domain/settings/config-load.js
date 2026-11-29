// Загрузка подписанного config: кэш → сеть (hedged) → запасные варианты (см. docs/config.md,
// «Подписанный конфиг»). Решает, ЧТО использовать; плоский config.json читает runtime-config.js.
//
// Результат: { config, meta, flat }:
//   config — проверенный объект config (ещё не validateRuntimeConfig) или null;
//   flat   — true, если нужно прочитать плоский config.json (переходный режим);
//   meta   — для диагностики: source (origin|mirror|cache|seed|flat|none), status (ok|stale|error|none),
//            seq, issuedAt, expiresAt, kid, host, mode, attempts[{host, reason}], clockSkewMs.
import { fetchSignedConfig, isAllowedConfigUrl } from "./config-fetch.js";
import { bumpTimeHigh, commitVerified, effectiveNow, getRevoked, lastSeq, loadCached } from "./config-cache.js";
import { verifySignedConfig } from "./signed-config.js";

function hostOf(url) {
	try {
		return new URL(url, globalThis.location?.href).host;
	} catch {
		return "";
	}
}

function absolute(url) {
	try {
		return new URL(url, globalThis.location?.href).href;
	} catch {
		return url;
	}
}

function metaFrom(res, extra) {
	const m = res.meta;
	return { seq: m.seq, issuedAt: m.issuedAt, expiresAt: m.expiresAt, kid: m.kid, audience: m.audience, ...extra };
}

function summarize(attempts) {
	return attempts.filter((a) => !a.ok).map((a) => ({ host: hostOf(a.source.url), reason: a.reason === "http" ? `http-${a.status ?? ""}` : a.reason }));
}

export function dedupeMirrors(list, exclude = []) {
	const out = [];
	const skip = new Set(exclude.map(absolute));
	for (const url of list) {
		if (typeof url !== "string" || !isAllowedConfigUrl(url)) continue;
		const abs = absolute(url);
		if (skip.has(abs) || out.includes(abs)) continue;
		out.push(abs);
	}
	return out;
}

let backgroundJob = null;

// ctx: { keys, storage, fetchImpl, now(), audience, mode, native, signedUrl, buildMirrors, force,
//        staggerMs, totalTimeoutMs, background(promise), onMeta(meta) }
export async function loadSignedConfig(ctx) {
	const { keys, storage, fetchImpl, audience, mode, native } = ctx;
	const clock = ctx.now ?? Date.now;
	const base = { mode, signed: true, source: "none", status: "none", attempts: [] };
	const verify = (text) =>
		verifySignedConfig(text, { keys, now: effectiveNow(storage, clock()), lastSeq: lastSeq(storage), audience, revoked: getRevoked(storage) });
	let clockSkewMs = null;
	const onDate = (date) => {
		clockSkewMs = date - clock();
		bumpTimeHigh(date, storage);
	};
	const accept = (fetched, via) => {
		commitVerified(fetched.text, fetched.res, via, storage, { keys, now: clock() });
		return fetched.res;
	};
	const cached = await loadCached({ keys, audience, storage, now: clock() });
	const cachedMirrors = cached?.res.meta.mirrors ?? [];
	const mirrors = dedupeMirrors([...(ctx.buildMirrors ?? []), ...cachedMirrors], [ctx.signedUrl]);
	const timing = { staggerMs: ctx.staggerMs, totalTimeoutMs: ctx.totalTimeoutMs };

	const fromCache = (extra = {}) => ({
		config: cached.res.config,
		meta: metaFrom(cached.res, { ...base, source: "cache", status: cached.res.meta.stale ? "stale" : "ok", via: cached.via, verifiedAt: cached.verifiedAt, ...extra }),
	});

	// Фоновое обновление: результат попадает только в кэш и meta; текущая сессия живёт на том, что взяла.
	const refreshLive = (sources) => {
		// loadRuntimeConfig зовут из нескольких мест (здоровье сервисов, подключение) — не плодим параллельные обходы сети.
		if (backgroundJob) return backgroundJob;
		const job = fetchSignedConfig({ sources, fetchImpl, verify, onDate, ...timing })
			.then((r) => {
				if (r.ok) {
					accept(r, r.source.kind === "origin" ? "origin" : "mirror");
					ctx.onMeta?.(metaFrom(r.res, { ...base, source: r.source.kind === "origin" ? "origin" : "mirror", status: r.res.meta.stale ? "stale" : "ok", host: hostOf(r.source.url), pendingRestart: true, clockSkewMs }));
				} else if (cached) {
					// сеть недоступна, а в диагностике до этого было «ок» из кэша: показываем правду
					ctx.onMeta?.(fromCache({ status: "error", attempts: summarize(r.attempts), clockSkewMs }).meta);
				}
				return r;
			})
			.finally(() => {
				backgroundJob = null;
			});
		backgroundJob = job;
		ctx.background?.(job.catch(() => {}));
		return job;
	};
	const liveSources = () => [
		...(native ? [] : [{ kind: "origin", url: ctx.signedUrl }]),
		...mirrors.map((url, i) => ({ kind: native && i === 0 ? "origin" : "mirror", url })),
	];

	if (native) {
		// Нативный клиент сети не ждёт: лучший из кэша и вшитого семени, обновление — в фоне.
		const seedRes = await fetchSignedConfig({ sources: [{ kind: "origin", url: ctx.signedUrl }], fetchImpl, verify: (t) => verifySignedConfig(t, { keys, now: effectiveNow(storage, clock()), lastSeq: 0, audience, revoked: getRevoked(storage) }), totalTimeoutMs: 2000 });
		let pick = null;
		if (cached && (!seedRes.ok || cached.res.meta.seq >= seedRes.res.meta.seq)) pick = fromCache();
		else if (seedRes.ok) {
			// семя принимаем в кэш только если не старее уже виденного (anti-rollback через seq)
			if (seedRes.res.meta.seq >= lastSeq(storage)) accept(seedRes, "seed");
			pick = { config: seedRes.res.config, meta: metaFrom(seedRes.res, { ...base, source: "seed", status: seedRes.res.meta.stale ? "stale" : "ok" }) };
		}
		if (!cached?.fresh && mirrors.length) refreshLive(liveSources());
		if (pick) return { ...pick, flat: false };
		return { config: null, flat: mode !== "strict", meta: { ...base, status: "error", attempts: summarize(seedRes.attempts) } };
	}

	if (cached?.fresh && !ctx.force) {
		refreshLive(liveSources());
		return { ...fromCache(), flat: false };
	}

	const net = await fetchSignedConfig({ sources: liveSources(), fetchImpl, verify, onDate, ...timing });
	if (net.ok) {
		const via = net.source.kind === "origin" ? "origin" : "mirror";
		accept(net, via);
		return { config: net.res.config, flat: false, meta: metaFrom(net.res, { ...base, source: via, status: net.res.meta.stale ? "stale" : "ok", host: hostOf(net.source.url), attempts: summarize(net.attempts), clockSkewMs }) };
	}
	const attempts = summarize(net.attempts);
	// Подписанного файла у origin нет вовсе (откат на плоский config.json) — переходный режим идёт на плоский.
	if (net.originAbsent && mode !== "strict") {
		return { config: null, flat: true, meta: { ...base, status: "none", attempts, clockSkewMs } };
	}
	if (cached) return { ...fromCache({ status: "error", attempts, clockSkewMs }), flat: false };
	return { config: null, flat: mode !== "strict", meta: { ...base, status: "error", attempts, clockSkewMs } };
}
