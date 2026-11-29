import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchSignedConfig, isAllowedConfigUrl } from "../src/domain/settings/config-fetch.js";
import { verifySignedConfig } from "../src/domain/settings/signed-config.js";
import { NOW, clientKeys, makeKey, signText, tamper } from "./helpers/signing.js";

const primary = makeKey("primary");
const keys = clientKeys(primary);
const ORIGIN = { kind: "origin", url: "https://ugolok.tech/config.signed.json" };
const M1 = { kind: "mirror", url: "https://raw.example/one.json" };
const M2 = { kind: "mirror", url: "https://cdn.example/two.json" };

const verify = (lastSeq = 0) => (text) => verifySignedConfig(text, { keys, now: NOW, audience: "ugolok.tech", lastSeq });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// routes: url → () => Response-like | Promise | throws. Журнал вызовов и признак abort.
function fakeFetch(routes) {
	const calls = [];
	const impl = async (url, init) => {
		calls.push({ url, init, aborted: false });
		const entry = calls[calls.length - 1];
		init.signal?.addEventListener("abort", () => (entry.aborted = true));
		const route = routes[url];
		if (!route) throw new Error("no route");
		const out = await route(init);
		return out;
	};
	return { impl, calls };
}

function ok(body, { headers = {}, status = 200, url } = {}) {
	return { ok: status >= 200 && status < 300, status, url, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => body };
}

const opts = { staggerMs: 40, totalTimeoutMs: 400, bothWindowMs: 20 };

test("свой origin ответил — зеркала не трогаются", async () => {
	const f = fakeFetch({ [ORIGIN.url]: () => ok(signText(primary)), [M1.url]: () => ok(signText(primary)) });
	const r = await fetchSignedConfig({ sources: [ORIGIN, M1], fetchImpl: f.impl, verify: verify(), ...opts });
	assert.equal(r.ok, true);
	assert.equal(r.source.kind, "origin");
	await sleep(80); // дольше паузы: зеркало не должно стартовать
	assert.deepEqual(f.calls.map((c) => c.url), [ORIGIN.url]);
	assert.equal(f.calls[0].init.cache, "no-store");
	assert.equal(f.calls[0].init.credentials, "omit");
});

test("origin упал — зеркала стартуют сразу, не ждут паузы", async () => {
	const f = fakeFetch({ [ORIGIN.url]: () => { throw new Error("down"); }, [M1.url]: () => ok(signText(primary)) });
	const t0 = Date.now();
	const r = await fetchSignedConfig({ sources: [ORIGIN, M1], fetchImpl: f.impl, verify: verify(), ...opts, staggerMs: 300 });
	assert.equal(r.ok, true);
	assert.equal(r.source.url, M1.url);
	assert.ok(Date.now() - t0 < 200);
});

test("origin завис — через паузу параллельно все зеркала, первый валидный побеждает, остальные отменены", async () => {
	const f = fakeFetch({
		[ORIGIN.url]: () => new Promise(() => {}),
		[M1.url]: async () => { await sleep(120); return ok(signText(primary)); },
		[M2.url]: async () => { await sleep(10); return ok(signText(primary)); },
	});
	const r = await fetchSignedConfig({ sources: [ORIGIN, M1, M2], fetchImpl: f.impl, verify: verify(), ...opts });
	assert.equal(r.ok, true);
	assert.equal(r.source.url, M2.url);
	assert.equal(f.calls.length, 3);
	assert.equal(f.calls.find((c) => c.url === ORIGIN.url).aborted, true);
	assert.equal(f.calls.find((c) => c.url === M1.url).aborted, true);
});

test("первый ответ подделан, второй валиден → берётся второй", async () => {
	const f = fakeFetch({ [ORIGIN.url]: () => ok(tamper(signText(primary))), [M1.url]: () => ok(signText(primary)) });
	const r = await fetchSignedConfig({ sources: [ORIGIN, M1], fetchImpl: f.impl, verify: verify(), ...opts });
	assert.equal(r.ok, true);
	assert.equal(r.source.url, M1.url);
	assert.equal(r.attempts[0].ok, false);
});

test("два валидных в окне — берётся больший seq", async () => {
	const f = fakeFetch({
		[ORIGIN.url]: () => new Promise(() => {}),
		[M1.url]: async () => ok(signText(primary, { seq: 5 })),
		[M2.url]: async () => { await sleep(10); return ok(signText(primary, { seq: 9 })); },
	});
	const r = await fetchSignedConfig({ sources: [ORIGIN, M1, M2], fetchImpl: f.impl, verify: verify(), ...opts, bothWindowMs: 60 });
	assert.equal(r.res.meta.seq, 9);
});

test("все сбоят → ok:false с причинами; 404 у origin помечается absent", async () => {
	const f = fakeFetch({ [ORIGIN.url]: () => ok("nope", { status: 404 }), [M1.url]: () => ok("<html>captive</html>"), [M2.url]: () => ok(signText(primary, { seq: 1 })) });
	const r = await fetchSignedConfig({ sources: [ORIGIN, M1, M2], fetchImpl: f.impl, verify: verify(3), ...opts });
	assert.equal(r.ok, false);
	assert.equal(r.originAbsent, true);
	const reasons = Object.fromEntries(r.attempts.map((a) => [a.source.url, a.reason]));
	assert.equal(reasons[ORIGIN.url], "http");
	assert.equal(reasons[M1.url], "bad-format");
	assert.equal(reasons[M2.url], "rollback");
});

test("общий таймаут: зависшие источники попадают в attempts как timeout", async () => {
	const f = fakeFetch({ [ORIGIN.url]: () => new Promise(() => {}), [M1.url]: () => new Promise(() => {}) });
	const t0 = Date.now();
	const r = await fetchSignedConfig({ sources: [ORIGIN, M1], fetchImpl: f.impl, verify: verify(), ...opts, totalTimeoutMs: 120 });
	assert.equal(r.ok, false);
	assert.ok(Date.now() - t0 < 400);
	assert.deepEqual(r.attempts.map((a) => a.reason).sort(), ["timeout", "timeout"]);
});

test("размер > 64 КБ, редирект на http, http-зеркало — отвергаются", async () => {
	const big = "x".repeat(70000);
	const f = fakeFetch({
		[ORIGIN.url]: () => ok(big),
		[M1.url]: () => ok(signText(primary), { url: "http://evil.example/c.json" }),
	});
	const r = await fetchSignedConfig({ sources: [ORIGIN, M1, { kind: "mirror", url: "http://plain.example/c.json" }], fetchImpl: f.impl, verify: verify(), ...opts });
	assert.equal(r.ok, false);
	const reasons = Object.fromEntries(r.attempts.map((a) => [a.source.url, a.reason]));
	assert.equal(reasons[ORIGIN.url], "too-large");
	assert.equal(reasons[M1.url], "insecure");
	assert.equal(reasons["http://plain.example/c.json"], "insecure");
	assert.equal(f.calls.some((c) => c.url.startsWith("http://plain")), false);
	// заявленный Content-Length
	const f2 = fakeFetch({ [ORIGIN.url]: () => ok(signText(primary), { headers: { "content-length": "999999" } }) });
	assert.equal((await fetchSignedConfig({ sources: [ORIGIN], fetchImpl: f2.impl, verify: verify(), ...opts })).attempts[0].reason, "too-large");
});

test("заголовок Date того же origin уходит в onDate; у зеркала — нет", async () => {
	const dates = [];
	const f = fakeFetch({ [ORIGIN.url]: () => ok(tamper(signText(primary)), { headers: { date: "Tue, 27 Oct 2026 12:00:00 GMT" } }), [M1.url]: () => ok(signText(primary), { headers: { date: "Tue, 27 Oct 2026 13:00:00 GMT" } }) });
	await fetchSignedConfig({ sources: [ORIGIN, M1], fetchImpl: f.impl, verify: verify(), onDate: (d) => dates.push(d), ...opts });
	assert.deepEqual(dates, [Date.parse("Tue, 27 Oct 2026 12:00:00 GMT")]);
});

test("isAllowedConfigUrl", () => {
	assert.equal(isAllowedConfigUrl("https://a.example/x"), true);
	assert.equal(isAllowedConfigUrl("http://a.example/x"), false);
	assert.equal(isAllowedConfigUrl("http://127.0.0.1:8080/x"), true);
	assert.equal(isAllowedConfigUrl("http://localhost/x"), true);
	assert.equal(isAllowedConfigUrl("capacitor://localhost/config.signed.json"), false);
	assert.equal(isAllowedConfigUrl("capacitor://localhost/config.signed.json", { isOrigin: true }), true);
	assert.equal(isAllowedConfigUrl("https://u:p@a.example/x"), false);
	assert.equal(isAllowedConfigUrl("javascript:1"), false);
});

test("нет fetch или источников — ok:false без исключений", async () => {
	assert.equal((await fetchSignedConfig({ sources: [], fetchImpl: () => {}, verify: verify() })).ok, false);
	assert.equal((await fetchSignedConfig({ sources: [ORIGIN], fetchImpl: null, verify: verify() })).ok, false);
});
