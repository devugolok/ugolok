// NAY-118. После сопряжения «Свой сервер» клиент сам включает relay и Blossom
// инстанса. Адреса приходят из /status или пейринг-кода, не из host агента.
import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
	DEFAULT_SETTINGS,
	loadUiSettings,
	saveUiSettings,
	pairSelfHostedServer,
	unpairSelfHostedServer,
	selfHostedApplyNotice,
	selfHostedServiceUrls,
	SelfHostedFingerprintMismatchError,
} from "../src/domain/settings/ui-settings.js";
import { uploadTarget, resetUserServers } from "../src/domain/files/servers.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const OFFICIAL_RELAY = "wss://relay.ugolok.tech";
const OFFICIAL_BLOSSOM = "https://blossom.ugolok.tech";
const ISLE_RELAY = "wss://relay.isle.example";
const ISLE_BLOSSOM = "https://files.isle.example";
const AGENT = { host: "203.0.113.42", port: 8443, token: "deadbeef", fingerprint: "cafe0001" };

before(async () => {
	await db.open();
});

beforeEach(async () => {
	resetUserServers();
	await db.table("uiSettings").clear();
	await db.table("events").clear();
	await saveUiSettings(
		ALICE_PUB,
		ALICE_PRIV,
		DB_KEY,
		{
			...DEFAULT_SETTINGS,
			relayUrls: [{ url: OFFICIAL_RELAY, read: true, write: true }],
			blossomUrls: [OFFICIAL_BLOSSOM],
			activeBlossomUrl: OFFICIAL_BLOSSOM,
		},
		async () => ({ ok: true }),
	);
});

after(() => {
	db.close();
});

function capturingPublish(bucket) {
	return async (event) => {
		bucket.push(event);
		return { ok: true };
	};
}

test("selfHostedServiceUrls: /status важнее кода, host агента не источник", () => {
	const urls = selfHostedServiceUrls(
		{ ...AGENT, relay: "wss://from-code.example", blossom: "https://from-code.example" },
		{ relay: "wss://from-status.example", blossom: " https://from-status.example " },
	);
	assert.deepEqual(urls, { relay: "wss://from-status.example", blossom: "https://from-status.example" });
	assert.deepEqual(selfHostedServiceUrls(AGENT, { services: [] }), { relay: "", blossom: "" });
	assert.equal(JSON.stringify(urls).includes(AGENT.host), false);
});

test("pairSelfHostedServer включает relay на чтение и запись и делает Blossom активным", async () => {
	const published = [];
	const result = await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, capturingPublish(published), {
		status: { relay: ISLE_RELAY, blossom: `${ISLE_BLOSSOM}/` },
	});
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(result.relayApplied, true);
	assert.equal(result.blossomApplied, true);
	assert.equal(result.relayChanged, true);
	assert.equal(result.blossomChanged, true);
	assert.deepEqual(selfHostedApplyNotice(result), { kind: "applied", relay: ISLE_RELAY, blossom: ISLE_BLOSSOM });
	assert.equal(settings.activeBlossomUrl, ISLE_BLOSSOM);
	assert.ok(settings.blossomUrls.includes(OFFICIAL_BLOSSOM));
	assert.ok(settings.blossomUrls.includes(ISLE_BLOSSOM));
	assert.equal(uploadTarget(), ISLE_BLOSSOM);
	const isleRelay = settings.relayUrls.find((r) => r.url === ISLE_RELAY);
	assert.deepEqual(isleRelay, { url: ISLE_RELAY, read: true, write: true });
	assert.ok(settings.relayUrls.some((r) => r.url === OFFICIAL_RELAY));
	assert.equal(settings.selfHostedServer.relay, ISLE_RELAY);
	assert.equal(JSON.stringify(settings).includes(`wss://${AGENT.host}`), false);
	assert.equal(JSON.stringify(settings).includes(`https://${AGENT.host}`), false);
	assert.ok(published.some((event) => event.kind === 10002 && JSON.stringify(event).includes(ISLE_RELAY)));
});

test("pairSelfHostedServer берёт адреса из пейринг-кода, если /status их не прислал", async () => {
	const result = await pairSelfHostedServer(
		ALICE_PUB,
		ALICE_PRIV,
		DB_KEY,
		{ ...AGENT, relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
		async () => ({ ok: true }),
		{ status: { version: "old" } },
	);
	assert.equal(result.relay, ISLE_RELAY);
	assert.equal(result.blossom, ISLE_BLOSSOM);
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(settings.activeBlossomUrl, ISLE_BLOSSOM);
	assert.equal(settings.selfHostedServer.relay, ISLE_RELAY);
});

test("pairSelfHostedServer не угадывает адреса из host и оставляет прежний Blossom", async () => {
	const result = await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, async () => ({ ok: true }), {
		status: { services: [{ Service: "relay", State: "running" }] },
	});
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(result.relayApplied, false);
	assert.equal(result.blossomApplied, false);
	assert.deepEqual(selfHostedApplyNotice(result), { kind: "missing" });
	assert.equal(settings.activeBlossomUrl, OFFICIAL_BLOSSOM);
	assert.equal(settings.relayUrls.length, 1);
	assert.equal(uploadTarget(), OFFICIAL_BLOSSOM);
	assert.equal(settings.selfHostedServer.host, AGENT.host);
});

test("битый адрес не включается: клиент показывает его для ручной вставки", async () => {
	const result = await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, async () => ({ ok: true }), {
		status: { relay: "https://relay.isle.example", blossom: "not a url" },
	});
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(result.relayApplied, false);
	assert.equal(result.blossomApplied, false);
	assert.equal(settings.activeBlossomUrl, OFFICIAL_BLOSSOM);
	assert.deepEqual(selfHostedApplyNotice(result), {
		kind: "manual",
		relay: "https://relay.isle.example",
		blossom: "not a url",
		missingRelay: false,
		missingBlossom: false,
	});
});

test("пришёл только Blossom — он активный, про relay сказано что адреса нет", async () => {
	const result = await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, async () => ({ ok: true }), {
		status: { blossom: ISLE_BLOSSOM },
	});
	assert.equal(result.blossomApplied, true);
	assert.equal(result.relayApplied, false);
	assert.equal((await loadUiSettings(ALICE_PUB, DB_KEY)).activeBlossomUrl, ISLE_BLOSSOM);
	assert.deepEqual(selfHostedApplyNotice(result), {
		kind: "manual",
		relay: "",
		blossom: "",
		missingRelay: true,
		missingBlossom: false,
	});
});

test("повторное сопряжение не дублирует адреса и не снимает галочки", async () => {
	const publish = async () => ({ ok: true });
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, publish, {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	const again = await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, { ...AGENT, token: "newtoken" }, publish, {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(again.relayChanged, false);
	assert.equal(again.blossomChanged, false);
	assert.equal(settings.relayUrls.filter((r) => r.url === ISLE_RELAY).length, 1);
	assert.equal(settings.blossomUrls.filter((u) => u === ISLE_BLOSSOM).length, 1);
	assert.equal(settings.selfHostedServer.token, "newtoken");
});

test("relay уже в списке, но без записи — сопряжение включает чтение и запись", async () => {
	await saveUiSettings(
		ALICE_PUB,
		ALICE_PRIV,
		DB_KEY,
		{
			...DEFAULT_SETTINGS,
			relayUrls: [{ url: ISLE_RELAY, read: true, write: false }],
			blossomUrls: [OFFICIAL_BLOSSOM],
			activeBlossomUrl: OFFICIAL_BLOSSOM,
		},
		async () => ({ ok: true }),
	);
	const result = await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, async () => ({ ok: true }), {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	assert.equal(result.relayChanged, true);
	const isle = (await loadUiSettings(ALICE_PUB, DB_KEY)).relayUrls.find((r) => r.url === ISLE_RELAY);
	assert.deepEqual(isle, { url: ISLE_RELAY, read: true, write: true });
});

test("отказ TOFU не переключает Blossom", async () => {
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, async () => ({ ok: true }));
	await assert.rejects(
		() =>
			pairSelfHostedServer(
				ALICE_PUB,
				ALICE_PRIV,
				DB_KEY,
				{ ...AGENT, fingerprint: "other" },
				async () => ({ ok: true }),
				{ status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM } },
			),
		SelfHostedFingerprintMismatchError,
	);
	assert.equal((await loadUiSettings(ALICE_PUB, DB_KEY)).activeBlossomUrl, OFFICIAL_BLOSSOM);
});

test("отсоединение снимает автодобавленные relay и Blossom и возвращает прежний активный", async () => {
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, async () => ({ ok: true }), {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	await unpairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, async () => ({ ok: true }));
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(settings.selfHostedServer, null);
	assert.equal(settings.activeBlossomUrl, OFFICIAL_BLOSSOM);
	assert.equal(settings.blossomUrls.includes(ISLE_BLOSSOM), false);
	assert.equal(settings.relayUrls.some((r) => r.url === ISLE_RELAY), false);
	assert.ok(settings.relayUrls.some((r) => r.url === OFFICIAL_RELAY));
	assert.equal(uploadTarget(), OFFICIAL_BLOSSOM);
});

test("install.sh печатает relay и Blossom человеческим языком и не берёт их из HOST", () => {
	const install = readFileSync("install-ugolok.sh", "utf8");
	const syntax = spawnSync("bash", ["-n", "install-ugolok.sh"], { encoding: "utf8" });
	assert.equal(syntax.status, 0, syntax.stderr);
	assert.match(install, /Relay — чтение и запись сообщений/);
	assert.match(install, /Blossom — файлы и вложения/);
	assert.match(install, /клиент подставит эти адреса сам/);
	assert.match(install, /wss:\/\/\$\{RELAY_DOMAIN\}/);
	assert.match(install, /https:\/\/\$\{BLOSSOM_DOMAIN\}/);
	assert.equal(install.includes("wss://${HOST}"), false);
	assert.equal(install.includes("https://${HOST}"), false);
});
