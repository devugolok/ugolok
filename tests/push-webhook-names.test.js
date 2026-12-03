// Имена бесед для вебхука (ТЗ notify-webhook §3.1, Н1): очистка и лимиты,
// сбор из mlsGroups + contactProfiles, флажок и синхронизация, ничего
// открытого в localStorage.
import "fake-indexeddb/auto";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { toEncryptedRow } from "../src/core/store/encrypted-table.js";
import { MLS_GROUPS_PLAINTEXT_FIELDS, CONTACT_PROFILES_PLAINTEXT_FIELDS } from "../src/core/store/table-fields.js";
import { sanitizeWebhookChatName, buildWebhookChatNames, WEBHOOK_CHAT_NAMES_MAX, WEBHOOK_CHAT_NAME_MAX } from "../src/domain/push/webhook-names.js";

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};
const W = await import("../src/domain/push/webhook.js");

const PRIV = new Uint8Array(32).fill(3);
const PUB = bytesToHex(getPublicKey(PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const BRIDGE = "https://relay.test.ugolok.tech/push";
const G1 = "a1".repeat(32);
const G2 = "b2".repeat(32);
const G3 = "c3".repeat(32);
const C1 = "11".repeat(32);
const C2 = "22".repeat(32);
const C3 = "33".repeat(32);

function res(status, body) {
	return { ok: status >= 200 && status < 300, status, json: async () => (body === undefined ? Promise.reject(new Error("no json")) : body) };
}
function recorder(responses) {
	const calls = [];
	const fetchImpl = async (url, opts) => {
		calls.push({ url, opts, body: opts.body ? JSON.parse(opts.body) : undefined });
		return responses.shift();
	};
	return { calls, fetchImpl };
}
const local = () => JSON.parse(store.get("ugolok:webhook.accounts") ?? "{}")[PUB];

beforeEach(async () => {
	store.clear();
	W.resetWebhookStateForTests();
	await db.table("mlsGroups").clear();
	await db.table("contactProfiles").clear();
});

test("sanitizeWebhookChatName: управляющие и bidi вычищаются, пробелы схлопываются, ≤64 кодовых точек", () => {
	assert.equal(sanitizeWebhookChatName("  Анна\n\tПетрова  "), "Анна Петрова");
	assert.equal(sanitizeWebhookChatName("evil\u202Etxt.exe"), "evil txt.exe");
	assert.equal(sanitizeWebhookChatName("a\u2066b\u200Fc"), "a b c");
	assert.equal(sanitizeWebhookChatName("x\uD800y"), "xy");
	assert.equal(sanitizeWebhookChatName("\u0000\u202E "), "");
	assert.equal(sanitizeWebhookChatName(null), "");
	const long = "🙂".repeat(WEBHOOK_CHAT_NAME_MAX + 10);
	const cut = sanitizeWebhookChatName(long);
	assert.equal(Array.from(cut).length, WEBHOOK_CHAT_NAME_MAX);
	assert.ok(cut.endsWith("🙂"), "суррогатная пара не разрезана");
});

test("buildWebhookChatNames: безымянные пропускаются (без префикса pubkey), кривые h отбрасываются, ≤200", () => {
	assert.deepEqual(buildWebhookChatNames([{ groupId: G1, name: "Анна" }, { groupId: G2, name: "" }, { groupId: G3 }, { groupId: "zz", name: "x" }]), { [G1]: "Анна" });
	const many = Array.from({ length: WEBHOOK_CHAT_NAMES_MAX + 50 }, (_, i) => ({ groupId: i.toString(16).padStart(64, "0"), name: `n${i}` }));
	const out = buildWebhookChatNames(many);
	assert.equal(Object.keys(out).length, WEBHOOK_CHAT_NAMES_MAX);
});

async function seed() {
	for (const [g, c] of [[G1, C1], [G2, C2], [G3, C3]]) {
		await db.table("mlsGroups").put(toEncryptedRow({ ownerPubkey: PUB, groupId: g, contactPubkey: c, state: "s", generation: 0 }, MLS_GROUPS_PLAINTEXT_FIELDS, DB_KEY));
	}
	await db.table("contactProfiles").put(toEncryptedRow({ ownerPubkey: PUB, contactPubkey: C1, name: "Анна", watched: 0, seenAt: 1 }, CONTACT_PROFILES_PLAINTEXT_FIELDS, DB_KEY));
	await db.table("contactProfiles").put(toEncryptedRow({ ownerPubkey: PUB, contactPubkey: C2, name: " Борис ", watched: 0, seenAt: 1 }, CONTACT_PROFILES_PLAINTEXT_FIELDS, DB_KEY));
	// C3 — без профиля: имени нет, в карту не попадает.
}

test("getMyChatNames: h → имя собеседника из зашифрованного кэша профилей", async () => {
	await seed();
	assert.deepEqual(await W.getMyChatNames(PUB, DB_KEY), { [G1]: "Анна", [G2]: "Борис" });
	assert.deepEqual(await W.getMyChatNames(PUB, DB_KEY, [G2]), { [G2]: "Борис" });
});

test("создание без chatNames — имена не уходят; с chatNames — флажок и карта; localStorage без имён", async () => {
	await seed();
	let rec = recorder([res(201, { status: "active", secret: "s", chat_names_enabled: false })]);
	await W.createWebhookForAccount(PUB, PRIV, DB_KEY, { url: "https://e/h" }, { bridgeUrl: BRIDGE, fetchImpl: rec.fetchImpl });
	assert.equal(rec.calls[0].body.chat_names, undefined);
	assert.equal(rec.calls[0].body.chat_names_enabled, undefined);
	assert.equal(local().names, undefined);

	rec = recorder([res(201, { status: "active", secret: "s", chat_names_enabled: true, chat_names_count: 2 })]);
	await W.createWebhookForAccount(PUB, PRIV, DB_KEY, { url: "https://e/h", chatNames: true }, { bridgeUrl: BRIDGE, fetchImpl: rec.fetchImpl });
	assert.equal(rec.calls[0].body.chat_names_enabled, true);
	assert.deepEqual(rec.calls[0].body.chat_names, { [G1]: "Анна", [G2]: "Борис" });
	const raw = store.get("ugolok:webhook.accounts");
	assert.ok(!raw.includes("Анна") && !raw.includes("Борис"), "имена в localStorage");
	assert.equal(local().names, true);
	assert.match(local().namesKey, /^[0-9a-f]{64}$/);
});

test("update: включить / не трогать (имена едут с группами) / выключить", async () => {
	const names = { [G1]: "Анна" };
	const rec = recorder([
		res(200, { status: "active", chat_names_enabled: true }),
		res(200, { status: "active", chat_names_enabled: true }),
		res(200, { status: "active", chat_names_enabled: false }),
		res(200, { status: "active", chat_names_enabled: false }),
	]);
	const o = { bridgeUrl: BRIDGE, groups: [G1], chatNames: names, fetchImpl: rec.fetchImpl };
	await W.updateWebhookForAccount(PUB, PRIV, DB_KEY, { chatNames: true }, o);
	assert.deepEqual(rec.calls[0].body, { groups: [G1], chat_names_enabled: true, chat_names: names });
	await W.updateWebhookForAccount(PUB, PRIV, DB_KEY, { windowSec: 60 }, o);
	assert.deepEqual(rec.calls[1].body, { groups: [G1], window_sec: 60, chat_names: names });
	await W.updateWebhookForAccount(PUB, PRIV, DB_KEY, { chatNames: false }, o);
	assert.deepEqual(rec.calls[2].body, { groups: [G1], chat_names_enabled: false });
	assert.equal(local().names, undefined);
	await W.updateWebhookForAccount(PUB, PRIV, DB_KEY, {}, o);
	assert.deepEqual(rec.calls[3].body, { groups: [G1] }, "выключено — имена больше не уходят");
});

test("update: имена выключил другой клиент → повтор без имён, флажок снимается", async () => {
	store.set("ugolok:webhook.accounts", JSON.stringify({ [PUB]: { groupsKey: G1, renewedAt: 1, names: true, namesKey: "x" } }));
	const rec = recorder([res(400, { error: "chat-names-disabled" }), res(200, { status: "active", chat_names_enabled: false })]);
	await W.updateWebhookForAccount(PUB, PRIV, DB_KEY, {}, { bridgeUrl: BRIDGE, groups: [G1], chatNames: { [G1]: "Анна" }, fetchImpl: rec.fetchImpl });
	assert.equal(rec.calls.length, 2);
	assert.equal(rec.calls[1].body.chat_names, undefined);
	assert.equal(local().names, undefined);
});

test("loadWebhook: флажок имён берётся с моста", async () => {
	let rec = recorder([res(200, { status: "active", chat_names_enabled: true })]);
	await W.loadWebhook(PUB, PRIV, { bridgeUrl: BRIDGE, fetchImpl: rec.fetchImpl });
	assert.equal(local().names, true);
	rec = recorder([res(200, { status: "active", chat_names_enabled: false })]);
	await W.loadWebhook(PUB, PRIV, { bridgeUrl: BRIDGE, fetchImpl: rec.fetchImpl });
	assert.equal(local().names, undefined);
});

test("notifyWebhookNamesMayHaveChanged: только при включённых именах; один отложенный PUT; без изменений — ничего", async () => {
	const timers = [];
	const setTimeoutImpl = (fn, ms) => {
		timers.push({ fn, ms });
		return timers.length;
	};
	await seed();
	// Нет вебхука / имена выключены — ничего.
	W.notifyWebhookNamesMayHaveChanged(PUB, PRIV, DB_KEY, { setTimeoutImpl });
	store.set("ugolok:webhook.accounts", JSON.stringify({ [PUB]: { groupsKey: [G1, G2, G3].sort().join(","), renewedAt: 1 } }));
	W.notifyWebhookNamesMayHaveChanged(PUB, PRIV, DB_KEY, { setTimeoutImpl });
	assert.equal(timers.length, 0);

	// Включены, имена поменялись → один PUT с группами и именами.
	const rec0 = recorder([res(200, { status: "active", chat_names_enabled: true })]);
	await W.updateWebhookForAccount(PUB, PRIV, DB_KEY, { chatNames: true }, { bridgeUrl: BRIDGE, fetchImpl: rec0.fetchImpl });
	await db.table("contactProfiles").put(toEncryptedRow({ ownerPubkey: PUB, contactPubkey: C3, name: "Вера", watched: 0, seenAt: 2 }, CONTACT_PROFILES_PLAINTEXT_FIELDS, DB_KEY));
	const rec = recorder([res(200, { status: "active", chat_names_enabled: true })]);
	const o = { setTimeoutImpl, bridgeUrl: BRIDGE, fetchImpl: rec.fetchImpl };
	W.notifyWebhookNamesMayHaveChanged(PUB, PRIV, DB_KEY, o);
	W.notifyWebhookNamesMayHaveChanged(PUB, PRIV, DB_KEY, o);
	W.notifyWebhookGroupsMayHaveChanged(PUB, PRIV, DB_KEY, [G1], o);
	assert.equal(timers.length, 1, "склейка в один PUT");
	assert.equal(timers[0].ms, W.WEBHOOK_GROUPS_DEBOUNCE_MS);
	await timers[0].fn();
	assert.equal(rec.calls.length, 1);
	assert.deepEqual(rec.calls[0].body.chat_names, { [G1]: "Анна", [G2]: "Борис", [G3]: "Вера" });
	assert.equal(rec.calls[0].body.groups.length, 3);

	// Ничего не изменилось → таймер срабатывает, но PUT не уходит (лимит мутаций моста).
	W.notifyWebhookNamesMayHaveChanged(PUB, PRIV, DB_KEY, o);
	await timers[1].fn();
	assert.equal(rec.calls.length, 1);
});
