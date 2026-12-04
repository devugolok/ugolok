// NAY-122. Свой push-мост после сопряжения: адрес только из инстанса,
// установщик поднимает ntfy сам и не включает вебхуки.
import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { bytesToHex } from "@noble/hashes/utils.js";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { loadUiSettings, pairSelfHostedServer, unpairSelfHostedServer } from "../src/domain/settings/ui-settings.js";
import { decodePairingCode } from "../src/domain/selfhost/pairing.js";
import { instancePushUrl, OWN_PUSH_BRIDGE_KEY, writeOwnPushBridge } from "../src/domain/push/selfhost-bridge.js";
import { resetRuntimeConfig, loadRuntimeConfig } from "../src/domain/settings/runtime-config.js";
import {
	enablePushForAccount,
	rebindPushToActiveBridge,
	isPushEnabled,
	resetPushRegistrationStateForTests,
} from "../src/domain/push/registration.js";
import { createPlatform as createCapacitorPlatform } from "../src/platform/capacitor.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const OFFICIAL = "https://relay.ugolok.tech/push";
const OWN = "https://relay.example.com/push";
const PAIRING = { host: "203.0.113.42", port: 8443, token: "deadbeef", fingerprint: "cafe0001" };

function makeStorage() {
	const map = new Map();
	return {
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => map.set(k, String(v)),
		removeItem: (k) => map.delete(k),
		clear: () => map.clear(),
	};
}

function encodeLikeAgent(obj) {
	const std = btoa(JSON.stringify(obj));
	return std.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fakePlatform() {
	return {
		os: "android",
		push: { available: () => true, enable: async () => {}, disable: async () => {}, syncFilters: async () => {} },
	};
}

function fakeFetch() {
	const calls = [];
	const fetchImpl = async (url, opts) => {
		calls.push({ url, method: opts?.method });
		return { ok: true, status: 200, json: async () => ({ endpoint: `${url}/topic`, topic: "topic", expires_at: 1 }) };
	};
	return { fetchImpl, calls };
}

before(async () => {
	await db.open();
});
beforeEach(async () => {
	await db.table("uiSettings").clear();
	await db.table("mlsGroups").clear();
	globalThis.localStorage = makeStorage();
	resetRuntimeConfig();
	resetPushRegistrationStateForTests();
});
after(() => db.close());

test("адрес моста берётся из status или кода и не собирается из host:port агента", () => {
	assert.equal(instancePushUrl({ push: OWN }, { host: "203.0.113.42", port: 8443 }), OWN);
	assert.equal(instancePushUrl({}, { host: "relay.example.com", port: 8443 }), "");
	assert.equal(instancePushUrl({ push: "http://relay.example.com/push" }, PAIRING), "");
	assert.equal(instancePushUrl({ push: "https://relay.example.com/register" }, PAIRING), "");
	const oldCode = encodeLikeAgent(PAIRING);
	assert.deepEqual(decodePairingCode(oldCode), PAIRING);
	const withPush = decodePairingCode(encodeLikeAgent({ ...PAIRING, push: OWN }));
	assert.equal(withPush.push, OWN);
	assert.equal(instancePushUrl({}, withPush), OWN);
});

test("сопряжение без поля push не ставит ownPush и не затирает официальный мост меткой", async () => {
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, { ...PAIRING, ownPush: true, push: "http://nope/push" }, async () => {});
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(settings.selfHostedServer.ownPush, undefined);
	assert.equal(settings.selfHostedServer.push, undefined);
	assert.equal(localStorage.getItem(OWN_PUSH_BRIDGE_KEY), null);
});

test("сопряжение с адресом инстанса включает свой мост, отсоединение возвращает официальный", async () => {
	await loadRuntimeConfig({ fetchImpl: async () => ({ ok: true, json: async () => ({ pushBridge: OFFICIAL }) }) });
	const first = fakeFetch();
	await enablePushForAccount(ALICE_PUB, ALICE_PRIV, DB_KEY, { platform: fakePlatform(), fetchImpl: first.fetchImpl });
	assert.equal(first.calls[0].url, `${OFFICIAL}/register`);
	assert.equal(isPushEnabled(), true);

	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, { ...PAIRING, push: OWN }, async () => {});
	const paired = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(paired.selfHostedServer.ownPush, true);
	assert.equal(paired.selfHostedServer.push, OWN);
	assert.equal(localStorage.getItem(OWN_PUSH_BRIDGE_KEY), OWN);

	const switched = fakeFetch();
	await rebindPushToActiveBridge(ALICE_PUB, ALICE_PRIV, DB_KEY, { platform: fakePlatform(), fetchImpl: switched.fetchImpl });
	assert.equal(switched.calls[0].method, "DELETE");
	assert.equal(switched.calls[0].url, `${OFFICIAL}/register`);
	assert.equal(switched.calls[1].method, "POST");
	assert.equal(switched.calls[1].url, `${OWN}/register`);

	await unpairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, async () => {});
	assert.equal(localStorage.getItem(OWN_PUSH_BRIDGE_KEY), null);
	const back = fakeFetch();
	await rebindPushToActiveBridge(ALICE_PUB, ALICE_PRIV, DB_KEY, { platform: fakePlatform(), fetchImpl: back.fetchImpl });
	assert.equal(back.calls[0].url, `${OWN}/register`);
	assert.equal(back.calls[0].method, "DELETE");
	assert.equal(back.calls[1].url, `${OFFICIAL}/register`);
	assert.equal(back.calls[1].method, "POST");
});

test("старое сопряжение без ownPush не переключает регистрацию", async () => {
	await loadRuntimeConfig({ fetchImpl: async () => ({ ok: true, json: async () => ({ pushBridge: OFFICIAL }) }) });
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, PAIRING, async () => {});
	writeOwnPushBridge("");
	const { fetchImpl, calls } = fakeFetch();
	await enablePushForAccount(ALICE_PUB, ALICE_PRIV, DB_KEY, { platform: fakePlatform(), fetchImpl });
	assert.equal(calls[0].url, `${OFFICIAL}/register`);
});

test("available() видит свой мост, даже если в config.json нет pushBridge", () => {
	const capacitor = createCapacitorPlatform();
	resetRuntimeConfig();
	assert.equal(capacitor.push.available(), false);
	localStorage.setItem(OWN_PUSH_BRIDGE_KEY, OWN);
	assert.equal(capacitor.push.available(), true);
	localStorage.removeItem(OWN_PUSH_BRIDGE_KEY);
});

test("setup-push.sh пишет секреты сам, не включает вебхуки и не вращает токен повторно", () => {
	const syntax = spawnSync("bash", ["-n", "agent/compose/setup-push.sh"], { encoding: "utf8" });
	assert.equal(syntax.status, 0, syntax.stderr);
	const installSyntax = spawnSync("bash", ["-n", "agent/install.sh"], { encoding: "utf8" });
	assert.equal(installSyntax.status, 0, installSyntax.stderr);

	const dir = mkdtempSync(join(tmpdir(), "nay122-"));
	const bin = join(dir, "bin");
	const compose = join(dir, "compose");
	const log = join(dir, "docker.log");
	mkdirSync(bin);
	mkdirSync(compose);
	writeFileSync(join(bin, "docker"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nif printf '%s' "$*" | grep -q "token add"; then\n  echo "token tk_testtoken123 created for user push-bridge, never expires"\nfi\nexit 0\n`);
	chmodSync(join(bin, "docker"), 0o755);
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		COMPOSE_DIR: compose,
		UGOLK_ROOT: process.cwd(),
		RELAY_DOMAIN: "relay.example.com",
		BLOSSOM_DOMAIN: "files.example.com",
	};
	const first = spawnSync("bash", ["agent/compose/setup-push.sh"], { encoding: "utf8", env });
	assert.equal(first.status, 0, first.stderr + first.stdout);
	const bridge = readFileSync(join(compose, "push-bridge.env"), "utf8");
	const plugin = readFileSync(join(compose, "push-bridge-plugin.env"), "utf8");
	assert.match(bridge, /^PUSH_NTFY_TOKEN=tk_testtoken123$/m);
	assert.match(bridge, /^PUSH_REGISTER_URL=https:\/\/relay\.example\.com\/push\/register$/m);
	assert.match(bridge, /^PUSH_PUBLIC_TOPIC_PREFIX=https:\/\/relay\.example\.com\/push$/m);
	assert.equal(/PUSH_WEBHOOK_ENABLED/.test(bridge), false);
	assert.equal(/FCM|firebase|google/i.test(bridge), false);
	const internal = plugin.match(/^PUSH_BRIDGE_INTERNAL_TOKEN=([0-9a-f]{64})$/m);
	assert.ok(internal, plugin);
	assert.match(bridge, new RegExp(`^PUSH_INTERNAL_TOKEN=${internal[1]}$`, "m"));
	assert.equal(readFileSync(join(compose, "policy-conf/whitelist.json"), "utf8").trim(), '["*"]');
	assert.equal(existsSync(join(compose, "blossom.env")), true);
	const callsAfterFirst = readFileSync(log, "utf8");
	assert.match(callsAfterFirst, /token add/);

	const second = spawnSync("bash", ["agent/compose/setup-push.sh"], { encoding: "utf8", env });
	assert.equal(second.status, 0, second.stderr + second.stdout);
	assert.equal(readFileSync(log, "utf8"), callsAfterFirst, "повтор не должен звать docker");
	assert.match(second.stdout, /не меняю/);

	const bad = spawnSync("bash", ["agent/compose/setup-push.sh"], {
		encoding: "utf8",
		env: { ...env, COMPOSE_DIR: join(dir, "other"), RELAY_DOMAIN: "https://relay.example.com" },
	});
	assert.notEqual(bad.status, 0);

	const composeYml = readFileSync("agent/compose/docker-compose.yml", "utf8");
	assert.match(composeYml, /binwiederhier\/ntfy:v2\.28\.0/);
	assert.match(composeYml, /push-bridge-server/);
	assert.equal(/PUSH_WEBHOOK_ENABLED/.test(composeYml), false);
	const caddy = readFileSync("agent/compose/Caddyfile", "utf8");
	assert.match(caddy, /handle \/push\/register/);
	assert.match(caddy, /handle_path \/push\/\*/);
	const strfry = readFileSync("agent/compose/strfry.conf.tmpl", "utf8");
	assert.match(strfry, /whitelist-plugin\.mjs/);
	const install = readFileSync("agent/install.sh", "utf8");
	assert.match(install, /setup-push\.sh/);
	assert.match(readFileSync("install-ugolok.sh", "utf8"), /bash "\$compose\/setup-push\.sh"/);
	rmSync(dir, { recursive: true, force: true });
});
