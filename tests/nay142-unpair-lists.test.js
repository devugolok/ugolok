// NAY-142. Разпарка снимает relay и Blossom, которые сопряжение добавило само,
// и возвращает прежний активный Blossom. Чужой адрес в списке не трогает.
import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { HELP_LOCALES } from "../scripts/help-pages.mjs";
import {
	DEFAULT_SETTINGS,
	loadUiSettings,
	saveUiSettings,
	pairSelfHostedServer,
	unpairSelfHostedServer,
} from "../src/domain/settings/ui-settings.js";
import { uploadTarget, resetUserServers } from "../src/domain/files/servers.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const OFFICIAL_RELAY = "wss://relay.ugolok.tech";
const OFFICIAL_BLOSSOM = "https://blossom.ugolok.tech";
const ISLE_RELAY = "wss://relay.isle.example";
const ISLE_BLOSSOM = "https://files.isle.example";
const THIRD_BLOSSOM = "https://files.other.example";
const AGENT = { host: "203.0.113.42", port: 8443, token: "deadbeef", fingerprint: "cafe0001" };
const publishOk = async () => ({ ok: true });

before(async () => {
	await db.open();
});

beforeEach(async () => {
	resetUserServers();
	await db.table("uiSettings").clear();
	await db.table("events").clear();
	await saveBase({
		relayUrls: [{ url: OFFICIAL_RELAY, read: true, write: true }],
		blossomUrls: [OFFICIAL_BLOSSOM],
		activeBlossomUrl: OFFICIAL_BLOSSOM,
	});
});

after(() => {
	db.close();
});

async function saveBase(patch) {
	await saveUiSettings(ALICE_PUB, ALICE_PRIV, DB_KEY, { ...DEFAULT_SETTINGS, ...patch }, publishOk);
}

test("разпарка публикует список релея без острова и возвращает Blossom", async () => {
	const published = [];
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, async (event) => {
		published.push(event);
		return { ok: true };
	}, { status: { relay: `${ISLE_RELAY}/`, blossom: `${ISLE_BLOSSOM}/` } });
	const paired = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(paired.selfHostedServer.addedRelay, true);
	assert.equal(paired.selfHostedServer.addedBlossom, true);
	assert.equal(paired.selfHostedServer.relay, ISLE_RELAY);
	assert.equal(paired.selfHostedServer.blossom, ISLE_BLOSSOM);
	assert.equal(paired.selfHostedServer.previousActiveBlossom, OFFICIAL_BLOSSOM);
	published.length = 0;
	const dropped = await unpairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, async (event) => {
		published.push(event);
		return { ok: true };
	});
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(dropped.relayChanged, true);
	assert.equal(dropped.blossomChanged, true);
	assert.equal(settings.selfHostedServer, null);
	assert.equal(settings.relayUrls.some((row) => row.url === ISLE_RELAY), false);
	assert.equal(settings.blossomUrls.includes(ISLE_BLOSSOM), false);
	assert.equal(settings.activeBlossomUrl, OFFICIAL_BLOSSOM);
	assert.equal(uploadTarget(), OFFICIAL_BLOSSOM);
	const relayList = published.find((event) => event.kind === 10002);
	assert.ok(relayList);
	assert.equal(JSON.stringify(relayList).includes(ISLE_RELAY), false);
	assert.equal(JSON.stringify(relayList).includes(OFFICIAL_RELAY), true);
});

test("повторное сопряжение не забывает, что адреса добавило приложение", async () => {
	const publish = publishOk;
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, publish, {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, { ...AGENT, token: "newtoken" }, publish, {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	const paired = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(paired.selfHostedServer.addedRelay, true);
	assert.equal(paired.selfHostedServer.addedBlossom, true);
	assert.equal(paired.selfHostedServer.previousActiveBlossom, OFFICIAL_BLOSSOM);
	await unpairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, publish);
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(settings.relayUrls.some((row) => row.url === ISLE_RELAY), false);
	assert.equal(settings.blossomUrls.includes(ISLE_BLOSSOM), false);
	assert.equal(settings.activeBlossomUrl, OFFICIAL_BLOSSOM);
});

test("релей, который уже был в списке, не удаляется, галочка записи возвращается", async () => {
	await saveBase({
		relayUrls: [
			{ url: OFFICIAL_RELAY, read: true, write: true },
			{ url: ISLE_RELAY, read: true, write: false },
		],
		blossomUrls: [OFFICIAL_BLOSSOM, ISLE_BLOSSOM],
		activeBlossomUrl: OFFICIAL_BLOSSOM,
	});
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, publishOk, {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, { ...AGENT, token: "newtoken" }, publishOk, {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	const paired = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(paired.selfHostedServer.addedRelay, false);
	assert.equal(paired.selfHostedServer.addedBlossom, false);
	assert.deepEqual(paired.selfHostedServer.previousRelay, { read: true, write: false });
	await unpairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, publishOk);
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.deepEqual(
		settings.relayUrls.find((row) => row.url === ISLE_RELAY),
		{ url: ISLE_RELAY, read: true, write: false },
	);
	assert.equal(settings.blossomUrls.includes(ISLE_BLOSSOM), true);
	assert.equal(settings.activeBlossomUrl, OFFICIAL_BLOSSOM);
});

test("если человек после сопряжения сменил активный Blossom, разпарка его не возвращает", async () => {
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, publishOk, {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	const paired = await loadUiSettings(ALICE_PUB, DB_KEY);
	await saveUiSettings(
		ALICE_PUB,
		ALICE_PRIV,
		DB_KEY,
		{ ...paired, blossomUrls: [...paired.blossomUrls, THIRD_BLOSSOM], activeBlossomUrl: THIRD_BLOSSOM },
		publishOk,
	);
	await unpairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, publishOk);
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(settings.activeBlossomUrl, THIRD_BLOSSOM);
	assert.equal(settings.blossomUrls.includes(ISLE_BLOSSOM), false);
	assert.equal(settings.blossomUrls.includes(THIRD_BLOSSOM), true);
});

test("единственный релей не стирается, даже если его добавило сопряжение", async () => {
	await pairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, AGENT, publishOk, {
		status: { relay: ISLE_RELAY, blossom: ISLE_BLOSSOM },
	});
	const paired = await loadUiSettings(ALICE_PUB, DB_KEY);
	await saveUiSettings(
		ALICE_PUB,
		ALICE_PRIV,
		DB_KEY,
		{ ...paired, relayUrls: paired.relayUrls.filter((row) => row.url === ISLE_RELAY) },
		publishOk,
	);
	const dropped = await unpairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, publishOk);
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(dropped.relayChanged, false);
	assert.deepEqual(settings.relayUrls, [{ url: ISLE_RELAY, read: true, write: true }]);
	assert.equal(settings.activeBlossomUrl, OFFICIAL_BLOSSOM);
});

test("старая запись без пометки addedRelay всё равно снимает сохранённые адреса острова", async () => {
	await saveBase({
		relayUrls: [
			{ url: OFFICIAL_RELAY, read: true, write: true },
			{ url: ISLE_RELAY, read: true, write: true },
		],
		blossomUrls: [OFFICIAL_BLOSSOM, ISLE_BLOSSOM],
		activeBlossomUrl: ISLE_BLOSSOM,
		selfHostedServer: {
			...AGENT,
			relay: ISLE_RELAY,
			blossom: `${ISLE_BLOSSOM}/`,
			pairedAt: 1,
			ownTurn: true,
		},
	});
	await unpairSelfHostedServer(ALICE_PUB, ALICE_PRIV, DB_KEY, publishOk);
	const settings = await loadUiSettings(ALICE_PUB, DB_KEY);
	assert.equal(settings.selfHostedServer, null);
	assert.equal(settings.relayUrls.some((row) => row.url === ISLE_RELAY), false);
	assert.equal(settings.blossomUrls.includes(ISLE_BLOSSOM), false);
	assert.equal(settings.activeBlossomUrl, OFFICIAL_BLOSSOM);
});

test("справка на каждом языке говорит, что отсоединение убирает автодобавленные адреса", () => {
	const needle = {
		ru: "Отсоединение убирает из списков Сеть",
		en: "Disconnect removes from the Network lists",
		es: "Desconectar quita de las listas de Red",
		de: "Trennen nimmt die Relay- und Dateiadressen",
		fr: "La déconnexion retire des listes Réseau",
		pt: "Desligar tira das listas Rede",
		it: "Lo scollegamento toglie dagli elenchi Rete",
		nl: "Loskoppelen haalt de relay- en bestandsadressen",
		pl: "Odłączenie zabiera z list Sieć",
		tr: "Bağlantıyı kesmek, uygulamanın kendisinin eklediği",
		ja: "切断すると、アプリが自分で追加した",
		zh: "断开后，应用自己加入的 relay",
	};
	for (const locale of HELP_LOCALES) {
		const text = readFileSync(new URL(`../src/content/help/${locale}/svoj-server.md`, import.meta.url), "utf8");
		assert.ok(text.includes(needle[locale]), `${locale}: нет фразы про отсоединение`);
	}
});
