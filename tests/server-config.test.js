import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeServerInput, fetchServerConfig, applyServerConfig, resetServerConfig, defaultServerHost } from "../src/domain/settings/server-config.js";
import { readBootstrapEndpoints, readCustomServer, effectiveTurnCredentialsUrl, BOOTSTRAP_ENDPOINTS_KEY, CUSTOM_SERVER_KEY } from "../src/domain/settings/bootstrap-endpoints.js";

function memoryStorage() {
	const map = new Map();
	return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k), _map: map };
}
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const GOOD = {
	instanceName: "Домашний Уголок",
	relays: ["wss://home.example/relay"],
	blossomServers: ["https://home.example/blossom"],
	iceServers: [{ urls: "stun:home.example:3478" }],
	turnCredentialsUrl: "/api/turn-credentials",
};

test("normalizeServerInput: домен, схема, wss, IP, мусор", () => {
	assert.deepEqual(normalizeServerInput("ugolok.tech"), { ok: true, origins: ["https://ugolok.tech", "http://ugolok.tech"] });
	assert.deepEqual(normalizeServerInput("  https://ugolok.tech/some/path?x=1  "), { ok: true, origins: ["https://ugolok.tech"] });
	assert.deepEqual(normalizeServerInput("wss://home.example/relay"), { ok: true, origins: ["https://home.example"] });
	assert.deepEqual(normalizeServerInput("192.168.1.5:8080"), { ok: true, origins: ["http://192.168.1.5:8080", "https://192.168.1.5:8080"] });
	assert.equal(normalizeServerInput("").error, "empty");
	assert.equal(normalizeServerInput("   ").error, "empty");
	assert.equal(normalizeServerInput("javascript:alert(1)").error, "invalid");
	assert.equal(normalizeServerInput("ftp://x.y").error, "invalid");
	assert.equal(normalizeServerInput("https://user:pw@x.y").error, "invalid");
	assert.equal(normalizeServerInput("two words").error, "invalid");
	assert.equal(normalizeServerInput(42).error, "empty");
});

test("fetchServerConfig: берёт <домен>/config.json и валидирует", async () => {
	const seen = [];
	const fetchImpl = async (url) => (seen.push(url), json(GOOD));
	const got = await fetchServerConfig("home.example", { fetchImpl });
	assert.equal(got.ok, true);
	assert.equal(got.origin, "https://home.example");
	assert.deepEqual(seen, ["https://home.example/config.json"]);
	assert.equal(got.name, "Домашний Уголок");
	assert.equal(got.hasCalls, true);
	assert.equal(got.config.turnCredentialsUrl, "https://home.example/api/turn-credentials");
});

test("fetchServerConfig: https недоступен — пробует http; ошибки различаются", async () => {
	const seen = [];
	const fetchImpl = async (url) => {
		seen.push(url);
		if (url.startsWith("https:")) throw new TypeError("fail");
		return json(GOOD);
	};
	const got = await fetchServerConfig("home.example", { fetchImpl });
	assert.equal(got.origin, "http://home.example");
	assert.equal(seen.length, 2);

	assert.equal((await fetchServerConfig("nope.example", { fetchImpl: async () => { throw new TypeError("net"); } })).error, "unreachable");
	assert.equal((await fetchServerConfig("nope.example", { fetchImpl: async () => json({}, 404) })).error, "not-config");
	assert.equal((await fetchServerConfig("nope.example", { fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }) })).error, "not-config");
	assert.equal((await fetchServerConfig("nope.example", { fetchImpl: async () => json({ foo: 1 }) })).error, "not-config");
	assert.equal((await fetchServerConfig("nope.example", { fetchImpl: async () => json({ relays: ["wss://a.b"] }) })).error, "incomplete");
	assert.equal((await fetchServerConfig("", { fetchImpl: async () => json(GOOD) })).error, "empty");
});

test("fetchServerConfig: таймаут не виснет", async () => {
	const fetchImpl = (url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
	const t0 = Date.now();
	const got = await fetchServerConfig("slow.example", { fetchImpl, timeoutMs: 30 });
	assert.equal(got.error, "unreachable");
	assert.ok(Date.now() - t0 < 2000);
});

test("applyServerConfig применяет набор целиком; resetServerConfig возвращает дефолты", async () => {
	const storage = memoryStorage();
	const defaults = readBootstrapEndpoints(storage);
	const found = await fetchServerConfig("home.example", { fetchImpl: async () => json(GOOD) });
	applyServerConfig(found, storage);
	const next = readBootstrapEndpoints(storage);
	assert.equal(next.relayUrl, "wss://home.example/relay");
	assert.equal(next.blossomUrl, "https://home.example/blossom");
	assert.equal(next.iceServers[0].urls, "stun:home.example:3478");
	const custom = readCustomServer(storage);
	assert.equal(custom.origin, "https://home.example");
	assert.equal(custom.name, "Домашний Уголок");
	assert.equal(effectiveTurnCredentialsUrl(storage), "https://home.example/api/turn-credentials");
	resetServerConfig(storage);
	assert.deepEqual(readBootstrapEndpoints(storage), defaults);
	assert.equal(readCustomServer(storage), null);
	assert.equal(storage.getItem(BOOTSTRAP_ENDPOINTS_KEY), null);
	assert.equal(storage.getItem(CUSTOM_SERVER_KEY), null);
});

test("свой сервер без turnCredentialsUrl — кредов официального не подставляем", async () => {
	const storage = memoryStorage();
	const { turnCredentialsUrl, ...noTurn } = GOOD;
	const found = await fetchServerConfig("home.example", { fetchImpl: async () => json(noTurn) });
	assert.equal(found.config.turnCredentialsUrl, "");
	applyServerConfig(found, storage);
	assert.equal(effectiveTurnCredentialsUrl(storage), "");
});

test("defaultServerHost: домен сайта, а на localhost/IP — ugolok.tech", () => {
	assert.equal(defaultServerHost({ hostname: "test.ugolok.tech" }), "test.ugolok.tech");
	assert.equal(defaultServerHost({ hostname: "localhost" }), "ugolok.tech");
	assert.equal(defaultServerHost({ hostname: "10.0.0.2" }), "ugolok.tech");
	assert.equal(defaultServerHost(null), "ugolok.tech");
});
