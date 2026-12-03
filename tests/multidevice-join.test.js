// FEATURE-SPECS/MULTIDEVICE.md, вариант A — подключение нового устройства к 1:1-группе.
// 1) Репро живого бага (лист 66bb): устройство потеряло MLS-состояние и вошло с ТЕМ ЖЕ
//    deviceId — ts-mls отказывает в Add («уже участник»), новое устройство не подключить.
//    Исправление: новый deviceId + ["retires", старый] → Remove(мёртвый)+Add одним commit'ом.
// 2) Живой случай sonya: совсем новое веб-устройство (443 в 19:46) не добавлялось вовсе.
//    Добавляет своё устройство той же identity, запасной путь — собеседник (таймер
//    10 мин, либо перед его собственной отправкой — 5 мин). Новое устройство читает новое.
import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { unwrap as nip59Unwrap } from "../src/core/crypto/nip59.js";
import {
	createOwnKeyPackage,
	createGroup,
	addMember,
	addMembers,
	joinFromWelcome,
	serializeState,
	deserializeState,
	encryptApplicationMessage,
	decryptApplicationMessage,
	deriveNostrEnvelopeKeys,
	commitMembershipChange,
	listMemberDevices,
	ownLeafIndex,
} from "../src/core/crypto/mls-session.js";
import { encrypt as nip44Encrypt } from "../src/core/crypto/nip44.js";
import { ensureChatEstablished, receiveGroupMessageEvent, computeGroupId, ensureOwnKeyPackagePublished } from "../src/domain/messaging/chat.js";
import {
	handleDeviceAnnounce,
	flushDueDeviceJoins,
	planDeviceJoin,
	deviceJoinDelayMs,
	pendingDeviceJoinCount,
	__setDeviceJoinClockForTests,
	__resetDeviceJoinStateForTests,
	SETTLE_MS,
	OWN_STEP_MS,
	PEER_FALLBACK_MS,
} from "../src/domain/messaging/devices.js";
import { getOrCreateDeviceId } from "../src/domain/identity/device.js";
import { getMlsDeviceId } from "../src/domain/messaging/mls-device-id.js";
import { toEncryptedRow, fromEncryptedRow } from "../src/core/store/encrypted-table.js";
import { MLS_GROUPS_PLAINTEXT_FIELDS } from "../src/core/store/table-fields.js";
import { keyPackageDeviceId } from "../src/core/crypto/mls-session.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const BOB_PRIV = new Uint8Array(32).fill(2);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB_PUB = bytesToHex(getPublicKey(BOB_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
const dec = (b) => JSON.parse(new TextDecoder().decode(b));
const b64 = (bytes) => btoa(String.fromCharCode.apply(null, bytes));

let fake;
function installClock(startMs) {
	fake = { t: startMs, timers: [] };
	__setDeviceJoinClockForTests({
		now: () => fake.t,
		setTimeout: (fn, ms) => {
			const h = { fn, at: fake.t + ms, done: false };
			fake.timers.push(h);
			return h;
		},
		clearTimeout: (h) => {
			if (h) h.done = true;
		},
	});
}
async function advance(ms) {
	fake.t += ms;
	for (const h of fake.timers) {
		if (!h.done && h.at <= fake.t) {
			h.done = true;
			await h.fn(); // отложенная попытка возвращает свой промис
		}
	}
}

before(async () => {
	await db.open();
});
beforeEach(async () => {
	for (const t of ["ownKeyPackage", "mlsGroups", "deviceIdentity", "knownDevices", "knownContactDevices", "processedGroupEvents", "messages"]) await db.table(t).clear();
	__resetDeviceJoinStateForTests();
	__setDeviceJoinClockForTests(null);
});
after(() => {
	__setDeviceJoinClockForTests(null);
	db.close();
});

// ── 1. Репро на уровне ts-mls ────────────────────────────────────────────────

const GID = new Uint8Array(32).fill(7);
const STALE = "66bb" + "0".repeat(28);

async function groupWithStaleLeaf() {
	const naysyWeb = await createOwnKeyPackage(ALICE_PUB, "naysy-web");
	const naysyAndroid = await createOwnKeyPackage(ALICE_PUB, "naysy-android");
	const sonyaOld = await createOwnKeyPackage(BOB_PUB, STALE);
	let creator = await createGroup(ALICE_PUB, naysyWeb, GID);
	const r = await addMembers(creator, [naysyAndroid.wireBytes, sonyaOld.wireBytes]);
	const android = await joinFromWelcome(naysyAndroid, r.welcomeWireBytes);
	return { creator: r.newSessionState, android };
}

test("репро 66bb: потерявшее состояние устройство с тем же deviceId не добавить — ts-mls отказывает", async () => {
	const { android } = await groupWithStaleLeaf();
	const sonyaSameId = await createOwnKeyPackage(BOB_PUB, STALE); // новый браузерный профиль, тот же id
	await assert.rejects(() => addMember(android, sonyaSameId.wireBytes), /already in the group|already/i);
	// и новое планирование не путает его с «новым»: лист с этим id — участник, коммита нет
	assert.equal(planDeviceJoin({ state: android, targetPubkey: BOB_PUB, deviceId: STALE }).action, "member");
});

test("исправление 66bb: новый deviceId + retires → Remove(мёртвый)+Add одним commit'ом, новое устройство читает", async () => {
	const { creator, android } = await groupWithStaleLeaf();
	const sonyaNew = await createOwnKeyPackage(BOB_PUB, "sonya-fresh");
	const plan = planDeviceJoin({ state: android, targetPubkey: BOB_PUB, deviceId: "sonya-fresh", retiresDeviceId: STALE, ownLeafIndex: ownLeafIndex(android) });
	assert.equal(plan.action, "replace");
	assert.equal(plan.removeLeafIndices.length, 1);

	const res = await commitMembershipChange(android, { addKeyPackages: [sonyaNew.wireBytes], removeLeafIndices: plan.removeLeafIndices });
	const devices = listMemberDevices(res.newSessionState).map((l) => l.deviceId).sort();
	assert.deepEqual(devices, ["naysy-android", "naysy-web", "sonya-fresh"], "мёртвый лист убран, новый добавлен");

	const sonya = await joinFromWelcome(sonyaNew, res.welcomeWireBytes);
	const creatorAfter = (await decryptApplicationMessage(creator, res.commitWireBytes)).newSessionState; // naysy-web применяет commit
	const msg = await encryptApplicationMessage(res.newSessionState, enc({ text: "привет с андроида" }));
	assert.deepEqual(dec((await decryptApplicationMessage(sonya, msg.wireBytes)).message), { text: "привет с андроида" });
	assert.deepEqual(dec((await decryptApplicationMessage(creatorAfter, msg.wireBytes)).message), { text: "привет с андроида" });
});

test("retires не трогает свой лист, чужую identity и лист того же id другой identity", async () => {
	const { android } = await groupWithStaleLeaf();
	assert.equal(planDeviceJoin({ state: android, targetPubkey: ALICE_PUB, deviceId: "x", retiresDeviceId: STALE }).action, "add");
	assert.equal(planDeviceJoin({ state: android, targetPubkey: ALICE_PUB, deviceId: "x", retiresDeviceId: "naysy-android", ownLeafIndex: ownLeafIndex(android) }).action, "add");
	assert.equal(planDeviceJoin({ state: android, targetPubkey: BOB_PUB, deviceId: "x", retiresDeviceId: "x" }).action, "add");
});

// ── 2. Чистые функции очерёдности ────────────────────────────────────────────

test("deviceJoinDelayMs: сначала свои устройства по порядку id, собеседник — через 10 мин, при отправке сразу", async () => {
	const { android } = await groupWithStaleLeaf();
	const c = 1_000_000; // created_at, сек
	const base = { state: android, targetPubkey: ALICE_PUB, deviceId: "naysy-new", createdAtSec: c, nowMs: c * 1000 };
	assert.equal(deviceJoinDelayMs({ ...base, myPubkey: ALICE_PUB, myDeviceId: "naysy-android" }), 0, "первое по порядку — сразу");
	assert.equal(deviceJoinDelayMs({ ...base, myPubkey: ALICE_PUB, myDeviceId: "naysy-web" }), OWN_STEP_MS);
	assert.equal(deviceJoinDelayMs({ ...base, myPubkey: ALICE_PUB, myDeviceId: "not-in-group" }), null);

	const peer = { state: android, targetPubkey: BOB_PUB, deviceId: "sonya-new", createdAtSec: c, nowMs: c * 1000, myPubkey: ALICE_PUB, myDeviceId: "naysy-android" };
	assert.equal(deviceJoinDelayMs(peer), PEER_FALLBACK_MS, "у sonya есть другой лист — ждём её устройства");
	assert.equal(deviceJoinDelayMs({ ...peer, sending: true }), 0, "отправка добавляет устройство сразу, иначе сообщение потеряно");
	assert.equal(deviceJoinDelayMs({ ...peer, retiresDeviceId: STALE }), 0, "единственный лист sonya мёртв — собеседник сразу");
	assert.equal(deviceJoinDelayMs({ ...peer, myDeviceId: "naysy-web", retiresDeviceId: STALE }), OWN_STEP_MS);
});

// ── 3. Доменный уровень: живой случай sonya ──────────────────────────────────

async function establish() {
	const bobKp = await createOwnKeyPackage(BOB_PUB, "bob-android");
	let wrap;
	await ensureChatEstablished(ALICE_PUB, ALICE_PRIV, DB_KEY, BOB_PUB, async (e) => {
		if (e.kind === 1059) wrap = e;
		return { ok: true };
	}, async () => new Map([["bob-android", { wireBytes: bobKp.wireBytes, createdAt: 1000 }]]));
	const rumor = nip59Unwrap(wrap, BOB_PRIV);
	await joinFromWelcome(bobKp, Uint8Array.from(atob(rumor.content), (ch) => ch.charCodeAt(0)));
	return bytesToHex(computeGroupId(ALICE_PUB, BOB_PUB));
}

async function aliceSends(groupIdHex, text) {
	const row = fromEncryptedRow(await db.table("mlsGroups").get([ALICE_PUB, groupIdHex]), DB_KEY);
	const st = deserializeState(row.state);
	const sent = await encryptApplicationMessage(st, enc({ text, lamportTs: 9, msgId: "m-" + text }));
	const keys = await deriveNostrEnvelopeKeys(st);
	return {
		kind: 445,
		tags: [["h", groupIdHex]],
		content: nip44Encrypt(b64(sent.wireBytes), keys.privateKey, bytesToHex(keys.publicKey)),
		id: "ev-" + text,
		pubkey: "x",
	};
}

async function bobDeviceReads(groupIdHex, bobState, event) {
	await db.table("mlsGroups").put(toEncryptedRow({ ownerPubkey: BOB_PUB, groupId: groupIdHex, contactPubkey: ALICE_PUB, state: serializeState(bobState) }, MLS_GROUPS_PLAINTEXT_FIELDS, DB_KEY));
	await db.table("processedGroupEvents").where("ownerPubkey").equals(BOB_PUB).delete();
	return receiveGroupMessageEvent(BOB_PUB, BOB_PRIV, DB_KEY, event, async () => ({ ok: true }));
}

function collector() {
	const out = [];
	return { out, publish: async (e) => (out.push(e), { ok: true }) };
}

test("sonya: новое веб-устройство собеседника — запасной путь по таймеру через 10 минут, затем читает новое", async () => {
	const groupIdHex = await establish();
	const created = 2_000_000;
	installClock(created * 1000 + 60_000); // увидели через минуту
	const sonyaWeb = await createOwnKeyPackage(BOB_PUB, "bob-web");
	const { out, publish } = collector();
	await handleDeviceAnnounce(ALICE_PUB, ALICE_PRIV, DB_KEY, publish, BOB_PUB, "bob-web", sonyaWeb.wireBytes, { createdAt: created, tags: [["device", "bob-web"]] });
	assert.equal(out.length, 0, "сначала ждём устройства самой sonya");
	assert.equal(pendingDeviceJoinCount(ALICE_PUB), 1);
	await advance(PEER_FALLBACK_MS - 60_000 - 1000);
	assert.equal(out.length, 0);
	await advance(2000);
	assert.equal(out.filter((e) => e.kind === 445).length, 1, "commit");
	const wrap = out.find((e) => e.kind === 1059);
	const rumor = nip59Unwrap(wrap, BOB_PRIV);
	const sonyaState = await joinFromWelcome(sonyaWeb, Uint8Array.from(atob(rumor.content), (ch) => ch.charCodeAt(0)));
	const ev = await aliceSends(groupIdHex, "после подключения");
	const got = await bobDeviceReads(groupIdHex, sonyaState, ev);
	assert.equal(got.text, "после подключения");
});

test("sonya: собеседник ОТПРАВЛЯЕТ сообщение раньше запасных 10 минут — сначала добавляет устройство, и оно читает это сообщение", async () => {
	const groupIdHex = await establish();
	const created = 3_000_000;
	installClock(created * 1000 + 30_000);
	const sonyaWeb = await createOwnKeyPackage(BOB_PUB, "bob-web");
	const { out, publish } = collector();
	await handleDeviceAnnounce(ALICE_PUB, ALICE_PRIV, DB_KEY, publish, BOB_PUB, "bob-web", sonyaWeb.wireBytes, { createdAt: created, tags: [["device", "bob-web"]] });

	fake.t = created * 1000 + 2 * 60_000; // свои устройства уже должны были успеть; не успели — добавляем до сообщения
	await flushDueDeviceJoins(ALICE_PUB, groupIdHex, { sending: true });
	assert.equal(out.filter((e) => e.kind === 445).length, 1);
	const rumor = nip59Unwrap(out.find((e) => e.kind === 1059), BOB_PRIV);
	const sonyaState = await joinFromWelcome(sonyaWeb, Uint8Array.from(atob(rumor.content), (ch) => ch.charCodeAt(0)));
	const ev = await aliceSends(groupIdHex, "то самое сообщение");
	assert.equal((await bobDeviceReads(groupIdHex, sonyaState, ev)).text, "то самое сообщение");
});

test("своё устройство той же identity добавляет новое сразу (после SETTLE), без ожидания собеседника", async () => {
	const groupIdHex = await establish();
	await db.table("ownKeyPackage").clear();
	// «моё» устройство — лист Алисы в группе; новое — её же веб
	const created = 4_000_000;
	installClock(created * 1000);
	const aliceWeb2 = await createOwnKeyPackage(ALICE_PUB, "alice-web-2");
	const { out, publish } = collector();
	await handleDeviceAnnounce(ALICE_PUB, ALICE_PRIV, DB_KEY, publish, ALICE_PUB, "alice-web-2", aliceWeb2.wireBytes, { createdAt: created, tags: [["device", "alice-web-2"]] });
	assert.equal(out.length, 0, "SETTLE: ждём дочитывания истории 443");
	await advance(SETTLE_MS + 10);
	assert.equal(out.filter((e) => e.kind === 445).length, 1);
	const rumor = nip59Unwrap(out.find((e) => e.kind === 1059), ALICE_PRIV);
	assert.deepEqual(rumor.tags[0], ["contact", BOB_PUB]);
	await joinFromWelcome(aliceWeb2, Uint8Array.from(atob(rumor.content), (ch) => ch.charCodeAt(0)));
	assert.ok(groupIdHex);
});

test("устаревшее объявление (старший created_at уже видели) не действует", async () => {
	await establish();
	const created = 5_000_000;
	installClock(created * 1000 + PEER_FALLBACK_MS + 5 * 60_000);
	const newer = await createOwnKeyPackage(BOB_PUB, "bob-web");
	const older = await createOwnKeyPackage(BOB_PUB, "bob-web");
	const { out, publish } = collector();
	await handleDeviceAnnounce(ALICE_PUB, ALICE_PRIV, DB_KEY, publish, BOB_PUB, "bob-web", newer.wireBytes, { createdAt: created + 100 });
	await handleDeviceAnnounce(ALICE_PUB, ALICE_PRIV, DB_KEY, publish, BOB_PUB, "bob-web", older.wireBytes, { createdAt: created });
	await advance(SETTLE_MS + 10);
	const wraps = out.filter((e) => e.kind === 1059);
	assert.equal(wraps.length, 1, "ровно одно добавление");
	const rumor = nip59Unwrap(wraps[0], BOB_PRIV);
	await joinFromWelcome(newer, Uint8Array.from(atob(rumor.content), (ch) => ch.charCodeAt(0))); // именно свежий пакет
});

// ── 4. Свой device id ────────────────────────────────────────────────────────

test("вход без MLS-состояния: новый deviceId, а не метка браузера, и тег retires со старой меткой", async () => {
	const legacy = await getOrCreateDeviceId();
	const { out, publish } = collector();
	await ensureOwnKeyPackagePublished(ALICE_PUB, ALICE_PRIV, DB_KEY, publish);
	const ev = out.find((e) => e.kind === 443);
	const id = ev.tags.find((t) => t[0] === "device")[1];
	assert.notEqual(id, legacy);
	assert.deepEqual(ev.tags.find((t) => t[0] === "retires"), ["retires", legacy]);
	assert.equal(await getMlsDeviceId(ALICE_PUB, DB_KEY), id, "дальше тот же id из пакета");
});

test("застрявший пакет со старой меткой браузера (групп нет) — ротация на новый id", async () => {
	const legacy = await getOrCreateDeviceId();
	const kp = await createOwnKeyPackage(ALICE_PUB, legacy);
	const { OWN_KEY_PACKAGE_PLAINTEXT_FIELDS } = await import("../src/core/store/table-fields.js");
	await db.table("ownKeyPackage").put(toEncryptedRow({ ownerPubkey: ALICE_PUB, ...kp }, OWN_KEY_PACKAGE_PLAINTEXT_FIELDS, DB_KEY));
	const { out, publish } = collector();
	await ensureOwnKeyPackagePublished(ALICE_PUB, ALICE_PRIV, DB_KEY, publish);
	const ev = out.find((e) => e.kind === 443);
	assert.ok(ev, "пакет переопубликован");
	assert.notEqual(ev.tags.find((t) => t[0] === "device")[1], legacy);
	assert.deepEqual(ev.tags.find((t) => t[0] === "retires"), ["retires", legacy]);
	const row = fromEncryptedRow(await db.table("ownKeyPackage").get(ALICE_PUB), DB_KEY);
	assert.notEqual(keyPackageDeviceId(row.wireBytes), legacy);
});

test("с группами — пакет без retires и с id своего листа", async () => {
	await establish();
	await db.table("ownKeyPackage").clear();
	const { out, publish } = collector();
	await ensureOwnKeyPackagePublished(ALICE_PUB, ALICE_PRIV, DB_KEY, publish);
	const ev = out.find((e) => e.kind === 443);
	assert.equal(ev.tags.find((t) => t[0] === "retires"), undefined);
});

// ── 5. Вариант B: «Восстановить переписку» и встречное восстановление ────────

test("B, glare: обе стороны одновременно восстанавливают — обе сходятся на группе с бОльшим поколением и переписываются", async () => {
	const { recreateChatConversation, acceptWelcome } = await import("../src/domain/messaging/chat.js");
	const kps = new Map();
	for (const [pub, priv] of [[ALICE_PUB, ALICE_PRIV], [BOB_PUB, BOB_PRIV]]) {
		const { out, publish } = collector();
		await ensureOwnKeyPackagePublished(pub, priv, DB_KEY, publish);
		const ev = out.find((e) => e.kind === 443);
		const id = ev.tags.find((t) => t[0] === "device")[1];
		kps.set(pub, new Map([[id, { wireBytes: Uint8Array.from(atob(ev.content), (c) => c.charCodeAt(0)), createdAt: ev.created_at }]]));
	}
	const fetchKps = async (pub) => kps.get(pub) ?? new Map();
	const a = collector();
	const b = collector();
	await recreateChatConversation(ALICE_PUB, ALICE_PRIV, BOB_PUB, DB_KEY, a.publish, fetchKps);
	await new Promise((r) => setTimeout(r, 2)); // поколение — от времени; разные миллисекунды
	await recreateChatConversation(BOB_PUB, BOB_PRIV, ALICE_PUB, DB_KEY, b.publish, fetchKps);
	const welcomeFor = (out, priv) => {
		const rumor = nip59Unwrap(out.find((e) => e.kind === 1059 && (() => { try { return nip59Unwrap(e, priv).kind === 444; } catch { return false; } })()), priv);
		return { bytes: Uint8Array.from(atob(rumor.content), (c) => c.charCodeAt(0)), gen: Number(rumor.tags.find((t) => t[0] === "gen")[1]) };
	};
	const toBob = welcomeFor(a.out, BOB_PRIV);
	const toAlice = welcomeFor(b.out, ALICE_PRIV);
	assert.ok(toAlice.gen > toBob.gen, "позже нажавший — бОльшее поколение");
	await acceptWelcome(BOB_PUB, DB_KEY, ALICE_PUB, toBob.bytes, toBob.gen); // проигравший — отклоняется
	await acceptWelcome(ALICE_PUB, DB_KEY, BOB_PUB, toAlice.bytes, toAlice.gen); // победивший — принят
	const gid = bytesToHex(computeGroupId(ALICE_PUB, BOB_PUB));
	const sa = deserializeState(fromEncryptedRow(await db.table("mlsGroups").get([ALICE_PUB, gid]), DB_KEY).state);
	const sb = deserializeState(fromEncryptedRow(await db.table("mlsGroups").get([BOB_PUB, gid]), DB_KEY).state);
	const m = await encryptApplicationMessage(sa, enc({ text: "сошлись" }));
	assert.deepEqual(dec((await decryptApplicationMessage(sb, m.wireBytes)).message), { text: "сошлись" });
});
