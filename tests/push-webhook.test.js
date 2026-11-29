import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { verify } from "../src/core/crypto/sign.js";
import { getWebhook, createWebhook, deleteWebhook, testWebhook } from "../src/core/transport/push-bridge-client.js";

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};

const W = await import("../src/domain/push/webhook.js");

const PRIV = new Uint8Array(32).fill(1);
const PUB = bytesToHex(getPublicKey(PRIV));
const BRIDGE = "https://relay.test.ugolok.tech/push";

function res(status, body) {
	return { ok: status >= 200 && status < 300, status, json: async () => (body === undefined ? Promise.reject(new Error("no json")) : body) };
}
function recorder(responses) {
	const calls = [];
	const fetchImpl = async (url, opts) => {
		calls.push({ url, opts, body: opts.body ? JSON.parse(opts.body) : undefined });
		const r = responses.shift();
		return typeof r === "function" ? r(url, opts) : r;
	};
	return { calls, fetchImpl };
}
function authEvent(opts) {
	return JSON.parse(Buffer.from(opts.headers.Authorization.slice(6), "base64").toString("utf8"));
}

beforeEach(() => {
	store.clear();
	W.resetWebhookStateForTests();
});

// ---- push-bridge-client ----

test("createWebhook: POST /push/webhook, NIP-98 с тегом payload = sha256(тело)", async () => {
	const { calls, fetchImpl } = recorder([res(200, { status: "active", secret: "whsec_x" })]);
	const out = await createWebhook(BRIDGE, { url: "https://example.com/h", kinds: ["messages"] }, PRIV, { fetchImpl });
	assert.equal(out.secret, "whsec_x");
	assert.equal(calls[0].url, BRIDGE + "/webhook");
	assert.equal(calls[0].opts.method, "POST");
	const ev = authEvent(calls[0].opts);
	assert.equal(ev.kind, 27235);
	assert.equal(ev.pubkey, PUB);
	assert.ok(verify(ev));
	const tag = (n) => ev.tags.find((t) => t[0] === n)?.[1];
	assert.equal(tag("u"), BRIDGE + "/webhook");
	assert.equal(tag("method"), "POST");
	assert.equal(tag("payload"), bytesToHex(sha256(utf8ToBytes(calls[0].opts.body))));
});

test("GET без тела — без тега payload", async () => {
	const { calls, fetchImpl } = recorder([res(200, { status: "active" })]);
	await getWebhook(BRIDGE, PRIV, { fetchImpl });
	assert.equal(authEvent(calls[0].opts).tags.find((t) => t[0] === "payload"), undefined);
});

test("getWebhook: 404 not-found → null; 404 без JSON (канал выключен) → reason unavailable", async () => {
	let { fetchImpl } = recorder([res(404, { error: "not-found" })]);
	assert.equal(await getWebhook(BRIDGE, PRIV, { fetchImpl }), null);
	({ fetchImpl } = recorder([res(404)]));
	await assert.rejects(getWebhook(BRIDGE, PRIV, { fetchImpl }), (e) => e.status === 404 && e.reason === "unavailable");
	({ fetchImpl } = recorder([res(500)]));
	await assert.rejects(getWebhook(BRIDGE, PRIV, { fetchImpl }), (e) => e.status === 500 && e.reason === "unavailable");
});

test("ошибки несут status и reason из поля error", async () => {
	const { fetchImpl } = recorder([res(400, { error: "url-scheme" })]);
	await assert.rejects(createWebhook(BRIDGE, { url: "http://x" }, PRIV, { fetchImpl }), (e) => e.status === 400 && e.reason === "url-scheme");
});

test("deleteWebhook: 404 not-found — не ошибка, 404 без JSON — ошибка", async () => {
	let { fetchImpl } = recorder([res(404, { error: "not-found" })]);
	await deleteWebhook(BRIDGE, PRIV, { fetchImpl });
	({ fetchImpl } = recorder([res(404)]));
	await assert.rejects(deleteWebhook(BRIDGE, PRIV, { fetchImpl }));
	({ fetchImpl } = recorder([res(204)]));
	await deleteWebhook(BRIDGE, PRIV, { fetchImpl });
});

test("testWebhook: POST /push/webhook/test", async () => {
	const { calls, fetchImpl } = recorder([res(200, { ok: true, code: "ok", status: "active" })]);
	assert.deepEqual(await testWebhook(BRIDGE, PRIV, { fetchImpl }), { ok: true, code: "ok", status: "active" });
	assert.equal(calls[0].url, BRIDGE + "/webhook/test");
	assert.equal(calls[0].opts.method, "POST");
});

// ---- domain/push/webhook.js ----

test("webhookBridgeUrl: pushBridge приоритетнее; иначе из relay (решение 8)", () => {
	assert.equal(W.webhookBridgeUrl({ pushBridge: "https://a/push", relays: ["wss://b"] }), "https://a/push");
	assert.equal(W.webhookBridgeUrl({ relays: ["wss://relay.test.ugolok.tech"] }), "https://relay.test.ugolok.tech/push");
	assert.equal(W.webhookBridgeUrl({ relays: ["wss://relay.test.ugolok.tech/"] }), "https://relay.test.ugolok.tech/push");
	assert.equal(W.webhookBridgeUrl({ relays: ["ws://localhost:7777"] }), "http://localhost:7777/push");
	assert.equal(W.webhookBridgeUrl({ relays: [] }), "");
	assert.equal(W.webhookBridgeUrl({ relays: ["https://x"] }), "");
	assert.equal(W.webhookBridgeUrl({ relays: ["not a url"] }), "");
});

test("createWebhookForAccount: тело с группами и self_key; локально — без адреса и секрета", async () => {
	const { calls, fetchImpl } = recorder([res(200, { status: "active", secret: "whsec_SECRET" })]);
	await W.createWebhookForAccount(PUB, PRIV, null, { url: "https://example.com/h" }, { bridgeUrl: BRIDGE, groups: ["g2", "g1"], fetchImpl, now: 5 });
	const b = calls[0].body;
	assert.equal(b.url, "https://example.com/h");
	assert.deepEqual(b.kinds, ["messages", "requests", "calls"]);
	assert.equal(b.window_sec, 30);
	assert.deepEqual(b.groups, ["g2", "g1"]);
	assert.equal(b.self_key, W.webhookSelfKeyHex(PRIV));
	assert.match(b.self_key, /^[0-9a-f]{64}$/);
	assert.ok(W.hasLocalWebhook(PUB));
	const raw = store.get("ugolok:webhook.accounts");
	assert.ok(!raw.includes("example.com") && !raw.includes("whsec_"));
	assert.deepEqual(JSON.parse(raw)[PUB], { groupsKey: "g1,g2", renewedAt: 5 });
});

test("createWebhookForAccount: suppressOwn=false → пустой self_key", async () => {
	const { calls, fetchImpl } = recorder([res(200, { status: "active", secret: "s" })]);
	await W.createWebhookForAccount(PUB, PRIV, null, { url: "https://e/h", suppressOwn: false, kinds: [], windowSec: 120 }, { bridgeUrl: BRIDGE, groups: [], fetchImpl });
	assert.equal(calls[0].body.self_key, "");
	assert.deepEqual(calls[0].body.kinds, []);
	assert.equal(calls[0].body.window_sec, 120);
});

test("updateWebhookForAccount: patch → тело моста", async () => {
	const { calls, fetchImpl } = recorder([res(200, { status: "active", secret: "n" })]);
	await W.updateWebhookForAccount(PUB, PRIV, null, { windowSec: 60, suppressOwn: false, rotateSecret: true, reenable: true }, { bridgeUrl: BRIDGE, groups: ["g"], fetchImpl });
	assert.equal(calls[0].opts.method, "PUT");
	assert.deepEqual(calls[0].body, { groups: ["g"], window_sec: 60, self_key: "", rotate_secret: true, reenable: true });
});

test("createWebhookForAccount: заголовок авторизации (§5.4) → auth_header_name/value; локально не хранится", async () => {
	const { calls, fetchImpl } = recorder([res(200, { status: "active", secret: "s", auth_header_name: "X-Sender-Key", auth_header_set: true })]);
	await W.createWebhookForAccount(PUB, PRIV, null, { url: "https://e/h", authHeader: { name: " X-Sender-Key ", value: "sk_test_value" } }, { bridgeUrl: BRIDGE, groups: [], fetchImpl });
	assert.equal(calls[0].body.auth_header_name, "X-Sender-Key");
	assert.equal(calls[0].body.auth_header_value, "sk_test_value");
	assert.ok(!store.get("ugolok:webhook.accounts").includes("sk_test"));
	// без заголовка — полей нет вовсе
	const r2 = recorder([res(200, { status: "active", secret: "s" })]);
	await W.createWebhookForAccount(PUB, PRIV, null, { url: "https://e/h", authHeader: { name: "", value: "" } }, { bridgeUrl: BRIDGE, groups: [], fetchImpl: r2.fetchImpl });
	assert.ok(!("auth_header_name" in r2.calls[0].body) && !("auth_header_value" in r2.calls[0].body));
});

test("updateWebhookForAccount: authHeader — задать, переименовать, убрать, не трогать", async () => {
	const { calls, fetchImpl } = recorder([res(200, {}), res(200, {}), res(200, {}), res(200, {}), res(200, {})]);
	const opts = { bridgeUrl: BRIDGE, groups: [], fetchImpl };
	await W.updateWebhookForAccount(PUB, PRIV, null, { authHeader: { name: "Authorization", value: "Bearer t" } }, opts);
	await W.updateWebhookForAccount(PUB, PRIV, null, { authHeader: { name: "X-Api-Key" } }, opts);
	await W.updateWebhookForAccount(PUB, PRIV, null, { authHeader: null }, opts);
	await W.updateWebhookForAccount(PUB, PRIV, null, { authHeader: { name: "  " } }, opts);
	await W.updateWebhookForAccount(PUB, PRIV, null, {}, opts);
	assert.deepEqual(calls[0].body, { groups: [], auth_header_name: "Authorization", auth_header_value: "Bearer t" });
	assert.deepEqual(calls[1].body, { groups: [], auth_header_name: "X-Api-Key" });
	assert.deepEqual(calls[2].body, { groups: [], auth_header_name: "" });
	assert.deepEqual(calls[3].body, { groups: [], auth_header_name: "" });
	assert.deepEqual(calls[4].body, { groups: [] });
});

test("проверка заголовка совпадает с правилами моста", () => {
	for (const n of ["Authorization", "X-Sender-Key", "x_api.key~1", "a".repeat(64)]) assert.equal(W.validateWebhookHeaderName(n), "", n);
	for (const n of ["", "a".repeat(65), "X Key", "X-Key:", "Ключ", "a\r\nb"]) assert.equal(W.validateWebhookHeaderName(n), "bad-header-name", n);
	for (const n of ["Host", "content-type", "Content-Length", "Transfer-Encoding", "Connection", "Upgrade", "TE", "Trailer", "Keep-Alive", "Proxy-Authorization", "Cookie", "X-Ugolok-Signature", "x-ugolok-timestamp"]) {
		assert.equal(W.validateWebhookHeaderName(n), "reserved-header", n);
	}
	assert.equal(W.validateWebhookHeaderValue("Bearer abc.DEF-123 ~!"), "");
	assert.equal(W.validateWebhookHeaderValue("v".repeat(1024)), "");
	for (const v of ["", "v".repeat(1025), "a\r\nX-Evil: 1", "a\nb", "tab\t", "ключ", "\x7f"]) assert.equal(W.validateWebhookHeaderValue(v), "bad-header-value", JSON.stringify(v));
});

test("нет моста → reason no-bridge", async () => {
	await assert.rejects(W.testWebhookForAccount(PRIV, { bridgeUrl: "" }), (e) => e.reason === "no-bridge");
});

test("deleteWebhookForAccount очищает локальную отметку; unregister — только если отметка есть", async () => {
	let { calls, fetchImpl } = recorder([res(200, { secret: "s" }), res(204)]);
	await W.createWebhookForAccount(PUB, PRIV, null, { url: "https://e/h" }, { bridgeUrl: BRIDGE, groups: [], fetchImpl });
	await W.deleteWebhookForAccount(PUB, PRIV, { bridgeUrl: BRIDGE, fetchImpl });
	assert.equal(W.hasLocalWebhook(PUB), false);
	({ calls, fetchImpl } = recorder([]));
	await W.unregisterWebhookForAccount(PUB, PRIV, { bridgeUrl: BRIDGE, fetchImpl });
	assert.equal(calls.length, 0);
});

test("syncWebhookOnLogin: продление раз в неделю", async () => {
	const WEEK = W.WEBHOOK_RENEWAL_INTERVAL_MS;
	let { calls, fetchImpl } = recorder([res(200, { secret: "s" })]);
	await W.createWebhookForAccount(PUB, PRIV, null, { url: "https://e/h" }, { bridgeUrl: BRIDGE, groups: ["g"], fetchImpl, now: 1000 });
	({ calls, fetchImpl } = recorder([res(200, { status: "active" })]));
	await W.syncWebhookOnLogin(PUB, PRIV, null, { bridgeUrl: BRIDGE, groups: ["g"], fetchImpl, now: 1000 + WEEK - 1 });
	assert.equal(calls.length, 0);
	await W.syncWebhookOnLogin(PUB, PRIV, null, { bridgeUrl: BRIDGE, groups: ["g"], fetchImpl, now: 1000 + WEEK });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].opts.method, "PUT");
	assert.deepEqual(calls[0].body, { groups: ["g"] });
});

test("syncWebhookOnLogin: PUT 404 → локальная отметка снимается", async () => {
	let { fetchImpl } = recorder([res(200, { secret: "s" })]);
	await W.createWebhookForAccount(PUB, PRIV, null, { url: "https://e/h" }, { bridgeUrl: BRIDGE, groups: [], fetchImpl, now: 0 });
	({ fetchImpl } = recorder([res(404, { error: "not-found" })]));
	await W.syncWebhookOnLogin(PUB, PRIV, null, { bridgeUrl: BRIDGE, groups: [], fetchImpl, now: W.WEBHOOK_RENEWAL_INTERVAL_MS });
	assert.equal(W.hasLocalWebhook(PUB), false);
});

test("syncWebhookOnLogin: чужое устройство — GET раз в неделю, найден → продлить", async () => {
	const { calls, fetchImpl } = recorder([res(404, { error: "not-found" }), res(200, { status: "active" }), res(200, { status: "active" })]);
	const o = { bridgeUrl: BRIDGE, groups: [], fetchImpl };
	await W.syncWebhookOnLogin(PUB, PRIV, null, { ...o, now: 10 });
	assert.deepEqual(calls.map((c) => c.opts.method), ["GET"]);
	await W.syncWebhookOnLogin(PUB, PRIV, null, { ...o, now: 20 });
	assert.equal(calls.length, 1);
	await W.syncWebhookOnLogin(PUB, PRIV, null, { ...o, now: 10 + W.WEBHOOK_RENEWAL_INTERVAL_MS });
	assert.deepEqual(calls.map((c) => c.opts.method), ["GET", "GET", "PUT"]);
	assert.ok(W.hasLocalWebhook(PUB));
});

test("syncWebhookOnLogin: ошибки не пробрасываются", async () => {
	const fetchImpl = async () => {
		throw new Error("offline");
	};
	await W.syncWebhookOnLogin(PUB, PRIV, null, { bridgeUrl: BRIDGE, fetchImpl, now: 1 });
});

test("notifyWebhookGroupsMayHaveChanged: склейка, без вебхука — ничего", async () => {
	const timers = [];
	const setTimeoutImpl = (fn, ms) => {
		timers.push({ fn, ms });
		return timers.length;
	};
	W.notifyWebhookGroupsMayHaveChanged(PUB, PRIV, null, ["x"], { setTimeoutImpl });
	assert.equal(timers.length, 0);

	let { fetchImpl } = recorder([res(200, { secret: "s" })]);
	await W.createWebhookForAccount(PUB, PRIV, null, { url: "https://e/h" }, { bridgeUrl: BRIDGE, groups: ["a"], fetchImpl });
	W.notifyWebhookGroupsMayHaveChanged(PUB, PRIV, null, ["a"], { setTimeoutImpl });
	assert.equal(timers.length, 0, "состав не изменился");

	const rec = recorder([res(200, { status: "active" })]);
	const o = { setTimeoutImpl, bridgeUrl: BRIDGE, groups: ["a", "b"], fetchImpl: rec.fetchImpl };
	W.notifyWebhookGroupsMayHaveChanged(PUB, PRIV, null, ["a", "b"], o);
	W.notifyWebhookGroupsMayHaveChanged(PUB, PRIV, null, ["a", "b", "c"], o);
	assert.equal(timers.length, 1);
	assert.equal(timers[0].ms, W.WEBHOOK_GROUPS_DEBOUNCE_MS);
	await timers[0].fn();
	assert.equal(rec.calls.length, 1);
	assert.deepEqual(rec.calls[0].body, { groups: ["a", "b"] });
	assert.equal(JSON.parse(store.get("ugolok:webhook.accounts"))[PUB].groupsKey, "a,b");
});
