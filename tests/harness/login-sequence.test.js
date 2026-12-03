// Сценарий входа до переноса в transport/session.js + login-sequence.js (transport-decomposition.md,
// шаг 13): фиксируем ТЕКУЩЕЕ поведение настоящего transport.js детерминированно — порядок шагов
// входа (журнал синхронизации), набор постоянных подписок на relay, тёплый повторный вход,
// повторный ensureConnected без нового входа и выход посреди входа (старый вход ничего не дописывает).
// Ожидание relay управляется вручную (насос событий выключен) — без гонок по таймерам.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createFakeRelay } from "./fake-relay.js";
import { createWsBridge } from "./ws-bridge.js";
import { spawnDevice } from "./scenario.js";

const PRIV_HEX = bytesToHex(new Uint8Array(32).fill(71));

const SYNC_KEYS = [
	"syncLog.connecting",
	"syncLog.connectingDone",
	"syncLog.loadingHistory",
	"syncLog.loadingHistoryDone",
	"syncLog.contacts",
	"syncLog.contactsDone",
	"syncLog.permissions",
	"syncLog.permissionsDone",
	"syncLog.settings",
	"syncLog.settingsDone",
	"syncLog.readMarks",
	"syncLog.readMarksDone",
	"syncLog.profile",
	"syncLog.profileDone",
	"syncLog.publishingKeyProfile",
	"syncLog.publishingKeyProfileDone",
	"syncLog.devices",
	"syncLog.devicesDone",
	"syncLog.chatHistory",
	"syncLog.chatHistoryDone",
	"syncLog.channels",
	"syncLog.channelsBackfilled",
	"syncLog.channelsNoChanges",
	"syncLog.files",
	"syncLog.filesDone",
	"syncLog.complete",
];

async function startRelay(t, { pump = true } = {}) {
	let bridge;
	const relay = createFakeRelay({ onDeliver: (connId, msg) => bridge.deliver(connId, msg) });
	bridge = createWsBridge(relay, { port: 0 });
	const { port } = await bridge.start();
	let timer = null;
	const startPump = () => {
		if (!timer) timer = setInterval(() => relay.flushAll(), 5);
	};
	const stopPump = () => {
		clearInterval(timer);
		timer = null;
	};
	if (pump) startPump();
	t.after(async () => {
		stopPump();
		await bridge.stop();
	});
	return { relay, bridge, url: `ws://127.0.0.1:${port}`, startPump, stopPump };
}

async function waitFor(fn, timeoutMs, stepMs = 50) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		last = await fn();
		if (last) return last;
		await new Promise((r) => setTimeout(r, stepMs));
	}
	return last;
}

const syncKeys = async (device) => (await device.call("syncLogKeys", { keys: SYNC_KEYS })).keys;
const uniqSorted = (list) => [...new Set(list)].sort();

// Порядок шагов входа: «complete» приходит из инкрементальной синхронизации, остальное — по порядку.
const COLD_STEPS = [
	"syncLog.connecting",
	"syncLog.connectingDone",
	"syncLog.loadingHistory",
	"syncLog.loadingHistoryDone",
	"syncLog.contacts",
	"syncLog.contactsDone",
	"syncLog.permissions",
	"syncLog.permissionsDone",
	"syncLog.settings",
	"syncLog.settingsDone",
	"syncLog.readMarks",
	"syncLog.readMarksDone",
	"syncLog.profile",
	"syncLog.profileDone",
	"syncLog.publishingKeyProfile",
	"syncLog.publishingKeyProfileDone",
	"syncLog.devices",
	"syncLog.devicesDone",
	"syncLog.chatHistory",
	"syncLog.chatHistoryDone",
	"syncLog.channels",
	"syncLog.channelsNoChanges",
	"syncLog.files",
	"syncLog.filesDone",
	"syncLog.complete",
];

// Постоянные подписки сразу после входа нового аккаунта (без контактов, каналов и папок).
const LOGIN_SUBS = ["call-signal", "channel-grants", "file-share-grants", "incoming-giftwrap", "incremental-sync", "live-contact-list", "live-discovery", "live-mirror"];

test("вход: шаги идут в прежнем порядке, постоянные подписки открыты; тёплый повторный вход — те же шаги", { timeout: 90000 }, async (t) => {
	const { relay, url } = await startRelay(t);
	const device = spawnDevice();
	t.after(() => device.kill());
	await device.call("init", { privKeyHex: PRIV_HEX, relayUrl: url });

	assert.equal((await device.call("tryConnect")).ok, true);
	const done = await waitFor(async () => (await syncKeys(device)).includes("syncLog.complete"), 20000);
	assert.ok(done, "инкрементальная синхронизация догнала relay");
	assert.deepEqual(await syncKeys(device), COLD_STEPS);
	const coldSubs = uniqSorted(relay.activeSubIds());
	assert.deepEqual(coldSubs, LOGIN_SUBS, "после входа открыты все постоянные подписки сеанса");
	assert.equal((await device.call("publishProbe", { text: "после входа" })).ok, true);

	// Выход и повторный вход тем же аккаунтом: тёплый вход пропускает холодную загрузку.
	await device.call("lockSession");
	assert.equal((await device.call("tryConnect")).ok, true);
	const warmDone = await waitFor(async () => (await syncKeys(device)).includes("syncLog.complete"), 20000);
	assert.ok(warmDone);
	assert.deepEqual(await syncKeys(device), COLD_STEPS);
	const warmSubs = await waitFor(async () => {
		const ids = uniqSorted(relay.activeSubIds());
		return ids.length >= coldSubs.length ? ids : null;
	}, 5000);
	assert.deepEqual(warmSubs, coldSubs, "после повторного входа открыт тот же набор подписок");
	assert.equal((await device.call("publishProbe", { text: "после тёплого входа" })).ok, true);
});

test("вход: повторный ensureConnected после готового входа не начинает вход заново", { timeout: 60000 }, async (t) => {
	const { relay, url } = await startRelay(t);
	const device = spawnDevice();
	t.after(() => device.kill());
	await device.call("init", { privKeyHex: PRIV_HEX, relayUrl: url });
	assert.equal((await device.call("tryConnect")).ok, true);
	const giftwrapReqs = () => relay.subscribeLog().filter((s) => s.subId === "incoming-giftwrap").length;
	const before = giftwrapReqs();
	assert.equal(before, 1);
	assert.equal((await device.call("tryConnect")).ok, true);
	assert.equal((await device.call("tryConnect")).ok, true);
	assert.equal(giftwrapReqs(), before, "готовый вход переиспользуется, gift wrap не переподписывается");
	assert.equal((await device.call("resume", { reason: "online" })).result, "wake");
	assert.equal((await device.call("publishProbe", { text: "живой" })).ok, true);
});

test("вход: выход посреди входа — прерванный вход ничего не дописывает, следующий вход работает", { timeout: 90000 }, async (t) => {
	const { relay, url, startPump } = await startRelay(t, { pump: false });
	const device = spawnDevice();
	t.after(() => device.kill());
	await device.call("init", { privKeyHex: PRIV_HEX, relayUrl: url });

	// relay принимает сокет, но не отвечает (насос выключен): вход застревает на первом запросе истории.
	await device.call("startConnect");
	const stuck = await waitFor(async () => (await syncKeys(device)).includes("syncLog.connectingDone"), 15000);
	assert.ok(stuck, "сокет открыт, вход ждёт relay");
	await device.call("lockSession");
	startPump();
	await device.call("awaitConnect");
	await new Promise((r) => setTimeout(r, 300));
	assert.notEqual((await device.call("connState")).state, "connected", "после выхода соединения нет");
	assert.equal((await device.call("publishProbe", { text: "после выхода" })).ok, false);
	assert.equal(relay.subscribeLog().filter((s) => s.subId === "incoming-giftwrap").length, 0, "прерванный вход не дошёл до gift wrap");
	assert.equal((await device.call("resume")).result, "idle");

	assert.equal((await device.call("tryConnect")).ok, true);
	assert.equal((await device.call("publishProbe", { text: "новый вход" })).ok, true);
	assert.equal(relay.subscribeLog().filter((s) => s.subId === "incoming-giftwrap").length, 1);
});
