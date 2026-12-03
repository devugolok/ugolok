import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	resolveCallIceServers,
	setSelfHostedTurnPairing,
	selfHostedTurnActive,
	setTurnAuthKey,
	resetTurnCredentialsCache,
	getLastTurnStatus,
} from "../src/domain/settings/bootstrap-endpoints.js";
import { loadRuntimeConfig, resetRuntimeConfig } from "../src/domain/settings/runtime-config.js";

const ROOT = join(import.meta.dirname, "..");
const PAIRING = { host: "203.0.113.42", port: 8443, token: "deadbeef", ownTurn: true };
const KEY = new Uint8Array(32).fill(7);

beforeEach(() => {
	resetRuntimeConfig();
	setTurnAuthKey(null);
	setSelfHostedTurnPairing(null);
	resetTurnCredentialsCache();
});

function agentBody(over = {}) {
	return {
		username: "1700000000",
		password: "agent-secret",
		ttl: 3600,
		uris: [
			"turn:203.0.113.42:3478?transport=udp",
			"turn:203.0.113.42:3478?transport=tcp",
			"turns:203.0.113.42:5349",
			"turns:turn.example:5349",
		],
		...over,
	};
}

test("после сопряжения 1:1 и комната берут креды агента, не официальный TURN", async () => {
	await loadRuntimeConfig({
		fetchImpl: async () => ({
			ok: true,
			json: async () => ({ turnCredentialsUrl: "https://ugolok.tech/api/turn-credentials" }),
		}),
	});
	setTurnAuthKey(KEY);
	setSelfHostedTurnPairing(PAIRING);
	const calls = [];
	const fetchImpl = async (url, opts) => {
		calls.push({ url, opts });
		return { ok: true, status: 200, json: async () => agentBody() };
	};
	const result = await resolveCallIceServers({ fetchImpl, privateKey: KEY, now: 1_000_000 });
	assert.equal(result.turn, "ok");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://203.0.113.42:8443/turn-credentials");
	assert.equal(calls[0].opts.headers.Authorization, "Bearer deadbeef");
	assert.ok(!calls.some((c) => String(c.url).includes("ugolok.tech")));
	const urls = result.iceServers.map((s) => s.urls);
	assert.deepEqual(urls, [
		"turn:203.0.113.42:3478?transport=udp",
		"turn:203.0.113.42:3478?transport=tcp",
		"turns:turn.example:5349",
	]);
	assert.ok(result.iceServers.every((s) => s.username === "1700000000" && s.credential === "agent-secret"));
	assert.equal(getLastTurnStatus(), "ok");
});

test("свой TURN не ждёт ключ сеанса: Bearer пейринга достаточен", async () => {
	setSelfHostedTurnPairing(PAIRING);
	assert.equal(selfHostedTurnActive(), true);
	let calls = 0;
	const result = await resolveCallIceServers({
		fetchImpl: async () => {
			calls++;
			return { ok: true, status: 200, json: async () => agentBody() };
		},
		now: 2_000_000,
	});
	assert.equal(calls, 1);
	assert.equal(result.turn, "ok");
	assert.notEqual(result.turn, "no-key");
});

test("старое сопряжение без ownTurn официальный адрес не подменяет", async () => {
	await loadRuntimeConfig({
		fetchImpl: async () => ({
			ok: true,
			json: async () => ({ turnCredentialsUrl: "https://ugolok.tech/api/turn-credentials" }),
		}),
	});
	setSelfHostedTurnPairing({ host: "203.0.113.42", port: 8443, token: "deadbeef" });
	assert.equal(selfHostedTurnActive(), false);
	const calls = [];
	const result = await resolveCallIceServers({
		privateKey: KEY,
		now: 3_000_000,
		fetchImpl: async (url) => {
			calls.push(url);
			return {
				ok: true,
				json: async () => ({ username: "off", credential: "off-secret", ttl: 3600, uris: ["turn:ugolok.tech:3478?transport=udp"] }),
			};
		},
	});
	assert.equal(result.turn, "ok");
	assert.equal(calls.length, 1);
	assert.equal(calls[0], "https://ugolok.tech/api/turn-credentials");
	assert.equal(result.iceServers.at(-1).urls, "turn:ugolok.tech:3478?transport=udp");
});

test("отсоединение возвращает официальный TURN и сбрасывает кэш кредов агента", async () => {
	setSelfHostedTurnPairing(PAIRING);
	const now = 4_000_000;
	let agentCalls = 0;
	await resolveCallIceServers({
		now,
		fetchImpl: async () => {
			agentCalls++;
			return { ok: true, status: 200, json: async () => agentBody() };
		},
	});
	assert.equal(agentCalls, 1);
	setSelfHostedTurnPairing(null);
	await loadRuntimeConfig({
		fetchImpl: async () => ({
			ok: true,
			json: async () => ({ turnCredentialsUrl: "https://ugolok.tech/api/turn-credentials" }),
		}),
	});
	const calls = [];
	const result = await resolveCallIceServers({
		privateKey: KEY,
		now: now + 1000,
		fetchImpl: async (url) => {
			calls.push(url);
			return {
				ok: true,
				json: async () => ({ username: "off", credential: "off-secret", ttl: 3600, uris: ["turn:ugolok.tech:3478?transport=udp"] }),
			};
		},
	});
	assert.deepEqual(calls, ["https://ugolok.tech/api/turn-credentials"]);
	assert.equal(result.iceServers.at(-1).credential, "off-secret");
});

test("агент недоступен: STUN-only, официальный TURN не запрашивается", async () => {
	await loadRuntimeConfig({
		fetchImpl: async () => ({
			ok: true,
			json: async () => ({
				turnCredentialsUrl: "https://ugolok.tech/api/turn-credentials",
				iceServers: [{ urls: "stun:stun.example:3478" }, { urls: "turn:ugolok.tech:3478" }],
			}),
		}),
	});
	setTurnAuthKey(KEY);
	setSelfHostedTurnPairing(PAIRING);
	const calls = [];
	const result = await resolveCallIceServers({
		privateKey: KEY,
		now: 5_000_000,
		fetchImpl: async (url) => {
			calls.push(url);
			return { ok: false, status: 501 };
		},
	});
	assert.equal(result.turn, "unavailable");
	assert.deepEqual(calls, ["https://203.0.113.42:8443/turn-credentials"]);
	assert.deepEqual(result.iceServers.map((s) => s.urls), ["stun:stun.example:3478"]);
});

test("поле credential агента принимается так же, как password", async () => {
	setSelfHostedTurnPairing(PAIRING);
	const result = await resolveCallIceServers({
		now: 6_000_000,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			json: async () => ({ username: "u", credential: "from-credential", ttl: 3600, uris: ["turn:203.0.113.42:3478?transport=udp"] }),
		}),
	});
	assert.equal(result.iceServers[0].credential, "from-credential");
});

test("только самоподписанный turns: на IP не попадает в RTCPeerConnection", async () => {
	setSelfHostedTurnPairing(PAIRING);
	const result = await resolveCallIceServers({
		now: 7_000_000,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			json: async () => ({ username: "u", password: "p", ttl: 3600, uris: ["turns:203.0.113.42:5349"] }),
		}),
	});
	assert.equal(result.turn, "unavailable");
	assert.equal(result.iceServers.length, 0);
});

test("coturn агента в сети хоста и без проброса диапазона 49152", () => {
	const text = readFileSync(join(ROOT, "agent/compose/docker-compose.yml"), "utf8");
	const start = text.indexOf("\n  coturn:");
	const next = text.slice(start + 1).search(/\n  [a-z]/);
	const coturn = text.slice(start, next >= 0 ? start + 1 + next : undefined);
	assert.match(coturn, /network_mode:\s*host/);
	assert.doesNotMatch(coturn, /49152-65535:49152-65535/);
	assert.doesNotMatch(coturn, /^\s+ports:/m);
});

test("агент отдаёт BrowserTurnURIs, не зашитый turns:", () => {
	const main = readFileSync(join(ROOT, "agent/cmd/agent/main.go"), "utf8");
	assert.match(main, /turncreds\.BrowserTurnURIs\(/);
	assert.doesNotMatch(main, /"turns:/);
});

test("1:1 и комнаты собирают ICE через resolveCallIceServers", () => {
	const call = readFileSync(join(ROOT, "src/ui/signals/call.js"), "utf8");
	const quick = readFileSync(join(ROOT, "src/ui/screens/quick/index.jsx"), "utf8");
	assert.match(call, /resolveCallIceServers/);
	assert.match(quick, /resolveCallIceServers/);
});
