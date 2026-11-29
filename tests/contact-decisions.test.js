import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { verify } from "../src/core/crypto/sign.js";
import { unwrap as nip59Unwrap, wrap as nip59Wrap } from "../src/core/crypto/nip59.js";
import { createContactRuntime } from "../src/domain/contacts/contact-runtime.js";
import { applyDecision } from "../src/domain/contacts/contact-fsm.js";
import { buildContactRequestRumor, buildContactAcceptedRumor } from "../src/domain/contacts/requests.js";
import { buildMuteListEvent, parseMuteListEvent } from "../src/domain/contacts/contacts.js";
import {
	CONTACT_DECISIONS_KIND,
	CONTACT_DECISIONS_D,
	mergeDecisions,
	decisionsAddTo,
	compactDecisions,
	buildDecisionsEvent,
	parseDecisionsEvent,
	decisionsFromRelationships,
	fillDecisions,
	isDecisionsEvent,
} from "../src/domain/contacts/decisions.js";
import { createFakeRelay } from "./helpers/fake-relay.js";

const OWNER_PRIV = new Uint8Array(32).fill(5);
const OWNER_PUBKEY = bytesToHex(getPublicKey(OWNER_PRIV));
const BOB_PRIV = new Uint8Array(32).fill(7);
const BOB_PUBKEY = bytesToHex(getPublicKey(BOB_PRIV));
const ALICE_PRIV = new Uint8Array(32).fill(9);
const ALICE_PUBKEY = bytesToHex(getPublicKey(ALICE_PRIV));
const CAROL_PUBKEY = "c".repeat(64);
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const NOW = () => Math.floor(Date.now() / 1000);

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await wipeDevice();
});

after(() => {
	db.close();
});

// «Переустановка»: локальная база пуста, реле — то же.
async function wipeDevice() {
	for (const t of ["contacts", "blockedContacts", "contactRequests", "contactRelationships", "events", "outbox"]) await db.table(t).clear();
}

function requestRumor(senderPriv, createdAt, greeting = "привет") {
	const rumor = nip59Unwrap(nip59Wrap(buildContactRequestRumor(greeting), senderPriv, OWNER_PUBKEY), OWNER_PRIV);
	rumor.created_at = createdAt;
	return rumor;
}

function acceptRumor(senderPriv, createdAt) {
	return nip59Unwrap(nip59Wrap(buildContactAcceptedRumor(createdAt), senderPriv, OWNER_PUBKEY), OWNER_PRIV);
}

function device(relay, extra = {}) {
	const journal = [];
	const runtime = createContactRuntime({
		ownerPubkey: OWNER_PUBKEY,
		privKey: OWNER_PRIV,
		dbKey: DB_KEY,
		publish: (event) => relay.publish(event),
		holdUntilDecisions: true,
		onJournal: (entry) => journal.push(entry),
		...extra,
	});
	return { runtime, journal };
}

const docsOn = (relay) => relay.events.filter((e) => isDecisionsEvent(e));
const latestDoc = (relay) => docsOn(relay).sort((a, b) => b.created_at - a.created_at)[0];

// Вход: документ и kind 10000 с реле, затем «загружено».
async function login(rt, relay) {
	const mute = relay.events.filter((e) => e.kind === 10000 && e.pubkey === OWNER_PUBKEY);
	for (const e of mute) await rt.reconcileMuteList(new Set(parseMuteListEvent(e, OWNER_PRIV)), e.created_at);
	await rt.applyDecisionEvents(docsOn(relay));
	await rt.markDecisionsSynced();
}

// --- decisions.js ---

test("mergeDecisions: побеждает больший at; при равном — blocked > removed > rejected > cleared", () => {
	const a = new Map([[BOB_PUBKEY, { s: "rejected", at: 10 }], [ALICE_PUBKEY, { s: "cleared", at: 5 }]]);
	const b = new Map([[BOB_PUBKEY, { s: "removed", at: 9 }], [ALICE_PUBKEY, { s: "blocked", at: 5 }]]);
	const merged = mergeDecisions(a, b);
	assert.deepEqual(merged.get(BOB_PUBKEY), { s: "rejected", at: 10 });
	assert.deepEqual(merged.get(ALICE_PUBKEY), { s: "blocked", at: 5 });
	// коммутативно — два устройства сходятся к одному
	assert.deepEqual([...mergeDecisions(b, a)], [...merged]);
});

test("mergeDecisions: невалидные записи (не hex, неизвестный статус, at не целое) отбрасываются", () => {
	const merged = mergeDecisions(
		new Map([
			["not-hex", { s: "rejected", at: 1 }],
			[BOB_PUBKEY, { s: "weird", at: 1 }],
			[ALICE_PUBKEY, { s: "removed", at: 1.5 }],
			[CAROL_PUBKEY, { s: "removed", at: 0 }],
		]),
	);
	assert.equal(merged.size, 0);
});

test("decisionsAddTo: true только если кандидат что-то добавляет или выигрывает", () => {
	const base = new Map([[BOB_PUBKEY, { s: "rejected", at: 10 }]]);
	assert.equal(decisionsAddTo(new Map(base), base), false);
	assert.equal(decisionsAddTo(new Map([[BOB_PUBKEY, { s: "removed", at: 9 }]]), base), false);
	assert.equal(decisionsAddTo(new Map([[BOB_PUBKEY, { s: "removed", at: 11 }]]), base), true);
	assert.equal(decisionsAddTo(new Map([[ALICE_PUBKEY, { s: "blocked", at: 1 }]]), base), true);
});

test("buildDecisionsEvent: kind 30078, один тег d, ни одного pubkey в открытом виде; round-trip", () => {
	const decisions = new Map([[BOB_PUBKEY, { s: "rejected", at: 100 }], [ALICE_PUBKEY, { s: "blocked", at: 200 }]]);
	const event = buildDecisionsEvent(OWNER_PRIV, decisions, 300);
	assert.equal(event.kind, CONTACT_DECISIONS_KIND);
	assert.deepEqual(event.tags, [["d", CONTACT_DECISIONS_D]]);
	assert.equal(event.created_at, 300);
	assert.equal(verify(event), true);
	const raw = JSON.stringify(event);
	assert.ok(!raw.includes(BOB_PUBKEY) && !raw.includes(ALICE_PUBKEY) && !raw.includes("rejected") && !raw.includes("blocked"));
	assert.deepEqual([...parseDecisionsEvent(event, OWNER_PRIV)].sort(), [...decisions].sort());
});

test("parseDecisionsEvent: чужой ключ и чужой автор — ошибка, не пустой документ", () => {
	const event = buildDecisionsEvent(OWNER_PRIV, new Map([[BOB_PUBKEY, { s: "rejected", at: 1 }]]), 5);
	assert.throws(() => parseDecisionsEvent(event, BOB_PRIV));
	const bobs = buildDecisionsEvent(BOB_PRIV, new Map(), 5);
	assert.throws(() => parseDecisionsEvent(bobs, OWNER_PRIV), /чужого/);
	assert.throws(() => parseDecisionsEvent({ ...event, tags: [["d", "other"]] }, OWNER_PRIV));
});

test("compactDecisions: не влезает — уходят сначала «снято», потом старые отказы; блокировки последними", () => {
	const map = new Map();
	for (let i = 0; i < 20; i++) map.set(i.toString(16).padStart(64, "0"), { s: i < 5 ? "cleared" : i < 15 ? "rejected" : "blocked", at: 1000 + i });
	const full = new TextEncoder().encode(JSON.stringify({ v: 1, peers: Object.fromEntries(map) })).length;
	const compact = compactDecisions(map, full - 600);
	const kept = [...compact.values()];
	assert.ok(kept.every((e) => e.s !== "cleared"), "«снято» выброшены первыми");
	assert.equal(kept.filter((e) => e.s === "blocked").length, 5, "блокировки на месте");
	assert.ok(compact.size < map.size);
	// большой документ всё равно собирается в пределе NIP-44
	const big = new Map();
	for (let i = 0; i < 1500; i++) big.set(i.toString(16).padStart(64, "0"), { s: "rejected", at: 1000 + i });
	const event = buildDecisionsEvent(OWNER_PRIV, big, 5);
	assert.ok(parseDecisionsEvent(event, OWNER_PRIV).size > 500);
});

test("decisionsFromRelationships + fillDecisions: миграция локальных решений, без спора с документом", () => {
	const derived = decisionsFromRelationships([
		{ peerPubkey: BOB_PUBKEY, name: "REJECTED_BY_ME", resolvedAt: 10 },
		{ peerPubkey: ALICE_PUBKEY, name: "BLOCKED", resolvedAt: 20 },
		{ peerPubkey: CAROL_PUBKEY, name: "NONE", resolvedAt: 30 },
		{ peerPubkey: "d".repeat(64), name: "NONE", resolvedAt: 0 },
		{ peerPubkey: "e".repeat(64), name: "CONTACT", resolvedAt: 40 },
		{ peerPubkey: "f".repeat(64), name: "INCOMING_PENDING", resolvedAt: 40 },
	]);
	assert.deepEqual(Object.fromEntries(derived), {
		[BOB_PUBKEY]: { s: "rejected", at: 10 },
		[ALICE_PUBKEY]: { s: "blocked", at: 20 },
		[CAROL_PUBKEY]: { s: "removed", at: 30 },
	});
	// «снято» в ту же секунду, что NONE после разблокировки, не превращается в «удалён»
	const doc = new Map([[CAROL_PUBKEY, { s: "cleared", at: 30 }], [ALICE_PUBKEY, { s: "blocked", at: 5 }]]);
	const filled = fillDecisions(doc, derived);
	assert.deepEqual(filled.get(CAROL_PUBKEY), { s: "cleared", at: 30 });
	assert.deepEqual(filled.get(ALICE_PUBKEY), { s: "blocked", at: 5 }, "блокировка уже записана — не переписываем");
	assert.deepEqual(filled.get(BOB_PUBKEY), { s: "rejected", at: 10 });
});

// --- contact-fsm.js applyDecision ---

const st = (name, resolvedAt = 0, extra = {}) => ({ name, peerPubkey: BOB_PUBKEY, resolvedAt, greeting: null, ...extra });

test("applyDecision: решение старше/равно resolvedAt — ничего не меняет", () => {
	for (const s of ["rejected", "removed", "blocked", "cleared"]) {
		const state = st("CONTACT", 100);
		assert.equal(applyDecision(state, { s, at: 100 }).state, state);
		assert.equal(applyDecision(state, { s, at: 50 }).commands.length, 0);
	}
});

test("applyDecision: rejected/removed/blocked переводят состояние и двигают resolvedAt, ничего не публикуя", () => {
	let r = applyDecision(st("INCOMING_PENDING", 10), { s: "rejected", at: 20 });
	assert.equal(r.state.name, "REJECTED_BY_ME");
	assert.equal(r.state.resolvedAt, 20);
	assert.deepEqual(r.commands.map((c) => c.type), ["UPSERT", "EMIT"]);
	r = applyDecision(st("CONTACT", 10), { s: "removed", at: 20 });
	assert.equal(r.state.name, "NONE");
	r = applyDecision(st("CONTACT", 10), { s: "blocked", at: 20 });
	assert.equal(r.state.name, "BLOCKED");
	r = applyDecision(st("NONE", 0), { s: "rejected", at: 20 });
	assert.equal(r.state.name, "REJECTED_BY_ME");
	for (const cmd of r.commands) assert.ok(!cmd.type.startsWith("PUBLISH") && !cmd.type.startsWith("UPDATE_"));
});

test("applyDecision: cleared снимает BLOCKED/REJECTED_BY_ME, у остальных только двигает resolvedAt", () => {
	assert.equal(applyDecision(st("BLOCKED", 10), { s: "cleared", at: 20 }).state.name, "NONE");
	assert.equal(applyDecision(st("REJECTED_BY_ME", 10), { s: "cleared", at: 20 }).state.name, "NONE");
	const r = applyDecision(st("CONTACT", 10), { s: "cleared", at: 20 });
	assert.equal(r.state.name, "CONTACT");
	assert.equal(r.state.resolvedAt, 20);
	assert.deepEqual(r.commands.map((c) => c.type), ["UPSERT"]);
});

test("applyDecision: исходящая заявка новее решения не трогается; старее — отказ/удаление её тоже не отменяют", () => {
	const out = st("OUTGOING_PENDING", 0, { sentAt: 50 });
	assert.equal(applyDecision(out, { s: "removed", at: 40 }).state, out);
	assert.equal(applyDecision(out, { s: "rejected", at: 60 }).state, out);
	assert.equal(applyDecision(out, { s: "removed", at: 60 }).state, out);
	assert.equal(applyDecision(out, { s: "blocked", at: 60 }).state.name, "BLOCKED");
});

// --- contact-runtime: удержание входящих до загрузки документа ---

test("удержание: до markDecisionsSynced входящая заявка не применяется и не уведомляет; после — обрабатывается", async () => {
	const relay = createFakeRelay();
	const { runtime, journal } = device(relay);
	await runtime.load();
	const rumor = requestRumor(BOB_PRIV, NOW());
	await runtime.handleIncomingRumor(rumor);
	await runtime.handleIncomingRumor(rumor); // повтор того же rumor не копится
	assert.equal(runtime.getPeerState(BOB_PUBKEY), null);
	assert.equal(journal.length, 0);
	assert.equal(runtime.decisionsSnapshot().held, 1);

	await runtime.markDecisionsSynced();
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "INCOMING_PENDING");
	assert.equal(journal.length, 1);
	assert.equal(runtime.decisionsSnapshot().held, 0);
	assert.equal(docsOn(relay).length, 0, "решений нет — документ не публикуется");
});

test("до загрузки документ не публикуется: отказ офлайн-до-синка уходит после, вместе с записями с реле", async () => {
	// на реле уже есть документ с другого устройства
	const relay2 = createFakeRelay();
	await relay2.publish(buildDecisionsEvent(OWNER_PRIV, new Map([[ALICE_PUBKEY, { s: "removed", at: 50 }]]), 60));
	const { runtime: rt2 } = device(relay2);
	await rt2.load();
	await rt2.handleIncomingRumor(requestRumor(BOB_PRIV, NOW()));
	// заявка удержана — отклонить её нельзя, но удалить контакт/заблокировать можно
	await rt2.block(CAROL_PUBKEY);
	assert.equal(docsOn(relay2).length, 1, "до загрузки — ни одной своей публикации документа");
	assert.equal(latestDoc(relay2).created_at, 60);

	await rt2.applyDecisionEvents(docsOn(relay2));
	await rt2.markDecisionsSynced();
	const doc = parseDecisionsEvent(latestDoc(relay2), OWNER_PRIV);
	assert.equal(doc.get(ALICE_PUBKEY)?.s, "removed", "чужая запись с реле сохранена");
	assert.equal(doc.get(CAROL_PUBKEY)?.s, "blocked", "своя блокировка добавлена");
	assert.ok(latestDoc(relay2).created_at > 60);
});

// --- переустановка ---

test("переустановка: давно отклонённая заявка (старый 3001 с реле) не всплывает и не уведомляет; новая — проходит", async () => {
	const relay = createFakeRelay();
	const OLD = NOW() - 3600;
	{
		const { runtime } = device(relay);
		await runtime.load();
		await login(runtime, relay);
		await runtime.handleIncomingRumor(requestRumor(BOB_PRIV, OLD));
		await runtime.reject(BOB_PUBKEY);
		assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "REJECTED_BY_ME");
	}
	assert.equal(parseDecisionsEvent(latestDoc(relay), OWNER_PRIV).get(BOB_PUBKEY)?.s, "rejected");

	await wipeDevice();
	const { runtime, journal } = device(relay);
	await runtime.load();
	// gift wrap без since: реле отдаёт старый 3001 раньше, чем загрузился документ
	await runtime.handleIncomingRumor(requestRumor(BOB_PRIV, OLD));
	await login(runtime, relay);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "REJECTED_BY_ME");
	assert.equal(journal.length, 0, "без уведомления");
	await runtime.handleIncomingRumor(requestRumor(BOB_PRIV, OLD)); // и повтор после загрузки
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "REJECTED_BY_ME");

	await runtime.handleIncomingRumor(requestRumor(BOB_PRIV, NOW() + 60, "ещё раз"));
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "INCOMING_PENDING", "свежая заявка проходит");
	// повторная заявка из REJECTED_BY_ME — без записи в журнал (прежнее правило FSM)
	assert.equal(journal.length, 0);
});

test("переустановка: удалённый контакт не возвращается старыми 3001/3004", async () => {
	const relay = createFakeRelay();
	const OLD = NOW() - 3600;
	{
		const { runtime } = device(relay);
		await runtime.load();
		await login(runtime, relay);
		await runtime.handleIncomingRumor(requestRumor(BOB_PRIV, OLD));
		await runtime.accept(BOB_PUBKEY);
		await runtime.removeContact(BOB_PUBKEY);
	}
	await wipeDevice();
	const { runtime, journal } = device(relay);
	await runtime.load();
	await runtime.handleIncomingRumor(requestRumor(BOB_PRIV, OLD));
	await runtime.handleIncomingRumor(acceptRumor(BOB_PRIV, OLD + 1));
	await login(runtime, relay);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "NONE");
	assert.equal(journal.length, 0);
});

test("переустановка: блокировка из закрытого kind 10000 и документа, старая заявка не всплывает", async () => {
	const relay = createFakeRelay();
	const OLD = NOW() - 3600;
	{
		const { runtime } = device(relay);
		await runtime.load();
		await login(runtime, relay);
		await runtime.block(BOB_PUBKEY);
	}
	const mute = relay.events.find((e) => e.kind === 10000);
	assert.deepEqual(mute.tags, [], "блокировка закрытая: публичных тегов нет");
	assert.ok(!JSON.stringify(mute).includes(BOB_PUBKEY));

	await wipeDevice();
	const { runtime, journal } = device(relay);
	await runtime.load();
	await runtime.handleIncomingRumor(requestRumor(BOB_PRIV, OLD));
	await login(runtime, relay);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "BLOCKED");
	assert.equal(journal.length, 0);
	const before = docsOn(relay).length;
	await runtime.markDecisionsSynced();
	assert.equal(docsOn(relay).length, before, "сошлись — повторной публикации нет");
});

// --- два устройства ---

test("два устройства: отказ на A — B переводит входящую в «Отклонённые» без уведомления; без лишних публикаций", async () => {
	const relay = createFakeRelay();
	const T = NOW() - 100;
	const A = device(relay);
	const B = device(relay);
	await A.runtime.load();
	await B.runtime.load();
	await login(A.runtime, relay);
	await login(B.runtime, relay);
	await A.runtime.handleIncomingRumor(requestRumor(BOB_PRIV, T));
	await B.runtime.handleIncomingRumor(requestRumor(BOB_PRIV, T));
	assert.equal(B.runtime.getPeerState(BOB_PUBKEY).name, "INCOMING_PENDING");

	await A.runtime.reject(BOB_PUBKEY);
	const docsAfterA = docsOn(relay).length;
	const changed = await B.runtime.applyDecisionEvents([latestDoc(relay)]);
	assert.equal(changed, 1);
	assert.equal(B.runtime.getPeerState(BOB_PUBKEY).name, "REJECTED_BY_ME");
	assert.equal(B.journal.length, 1, "только исходное уведомление о заявке");
	assert.equal(docsOn(relay).length, docsAfterA, "B ничего не добавил — не публикует");
});

test("два устройства: блок на A, разблокировка на A — «снято» снимает блок на B; заявка времён блока не всплывает", async () => {
	const relay = createFakeRelay();
	const A = device(relay);
	const B = device(relay);
	await A.runtime.load();
	await B.runtime.load();
	await login(A.runtime, relay);
	await login(B.runtime, relay);

	await A.runtime.block(BOB_PUBKEY);
	await B.runtime.applyDecisionEvents([latestDoc(relay)]);
	assert.equal(B.runtime.getPeerState(BOB_PUBKEY).name, "BLOCKED");

	const blockedAt = A.runtime.getPeerState(BOB_PUBKEY).resolvedAt;
	await A.runtime.unblock(BOB_PUBKEY);
	const clearedAt = A.runtime.getPeerState(BOB_PUBKEY).resolvedAt;
	assert.ok(clearedAt > blockedAt, "разблокировка двигает resolvedAt");
	assert.deepEqual(parseDecisionsEvent(latestDoc(relay), OWNER_PRIV).get(BOB_PUBKEY), { s: "cleared", at: clearedAt });

	// B видит только документ (kind 10000 мог задержаться)
	await B.runtime.applyDecisionEvents([latestDoc(relay)]);
	assert.equal(B.runtime.getPeerState(BOB_PUBKEY).name, "NONE");
	await B.runtime.handleIncomingRumor(requestRumor(BOB_PRIV, blockedAt));
	assert.equal(B.runtime.getPeerState(BOB_PUBKEY).name, "NONE", "заявка времён блокировки не всплывает");
	assert.equal(B.journal.length, 0);

	// старый документ (блок), пришедший позже, «снято» не перебивает
	const stale = buildDecisionsEvent(OWNER_PRIV, new Map([[BOB_PUBKEY, { s: "blocked", at: blockedAt }]]), blockedAt);
	await B.runtime.applyDecisionEvents([stale]);
	assert.equal(B.runtime.getPeerState(BOB_PUBKEY).name, "NONE");
});

test("два устройства: устаревший документ одного не теряет записи другого — дополняет и сходится", async () => {
	const relay = createFakeRelay();
	const A = device(relay);
	const B = device(relay);
	await A.runtime.load();
	await B.runtime.load();
	await login(A.runtime, relay);
	await login(B.runtime, relay);

	await A.runtime.block(BOB_PUBKEY);
	const docA = latestDoc(relay);
	// B ещё не видел docA и публикует свой (без Боба), более поздний — на реле он
	// заменяет docA. (Документ B собран напрямую: в тесте у устройств общая IndexedDB.)
	const docB = buildDecisionsEvent(OWNER_PRIV, new Map([[ALICE_PUBKEY, { s: "blocked", at: docA.created_at }]]), docA.created_at + 1);
	await relay.publish(docB);
	assert.equal(parseDecisionsEvent(latestDoc(relay), OWNER_PRIV).has(BOB_PUBKEY), false);

	// живая подписка: A получает docB — видит, что на реле нет Боба, дополняет
	await A.runtime.applyDecisionEvents([docB]);
	await B.runtime.applyDecisionEvents([latestDoc(relay)]);
	const merged = parseDecisionsEvent(latestDoc(relay), OWNER_PRIV);
	assert.equal(merged.get(BOB_PUBKEY)?.s, "blocked");
	assert.equal(merged.get(ALICE_PUBKEY)?.s, "blocked");
	assert.equal(A.runtime.getPeerState(ALICE_PUBKEY).name, "BLOCKED");
	assert.equal(B.runtime.getPeerState(BOB_PUBKEY).name, "BLOCKED");
	assert.equal(B.runtime.getPeerState(ALICE_PUBKEY).name, "BLOCKED");

	// дальше тишина: применение итогового документа ничего не публикует
	const count = docsOn(relay).length;
	await A.runtime.applyDecisionEvents([latestDoc(relay)]);
	await B.runtime.applyDecisionEvents([latestDoc(relay)]);
	assert.equal(docsOn(relay).length, count);
});

// --- миграция ---

test("миграция: локальные REJECTED_BY_ME / BLOCKED / удалённый контакт переносятся в документ при первом входе", async () => {
	const relay = createFakeRelay();
	const T = NOW() - 500;
	{
		// старая версия: решения только локально, документа нет
		const old = createContactRuntime({ ownerPubkey: OWNER_PUBKEY, privKey: OWNER_PRIV, dbKey: DB_KEY, publish: async () => ({ ok: true }) });
		await old.load();
		await old.handleIncomingRumor(requestRumor(BOB_PRIV, T));
		await old.reject(BOB_PUBKEY);
		await old.block(ALICE_PUBKEY);
		await old.handleIncomingRumor(requestRumor(new Uint8Array(32).fill(11), T));
		const dave = bytesToHex(getPublicKey(new Uint8Array(32).fill(11)));
		await old.accept(dave);
		await old.removeContact(dave);
	}
	assert.equal(docsOn(relay).length, 0);
	const { runtime } = device(relay);
	await runtime.load();
	await login(runtime, relay);
	const doc = parseDecisionsEvent(latestDoc(relay), OWNER_PRIV);
	assert.equal(doc.get(BOB_PUBKEY)?.s, "rejected");
	assert.equal(doc.get(ALICE_PUBKEY)?.s, "blocked");
	assert.equal(doc.get(bytesToHex(getPublicKey(new Uint8Array(32).fill(11))))?.s, "removed");
	// своя копия — в таблице events (следующий вход без реле)
	assert.ok((await db.table("events").where("[pubkey+kind]").equals([OWNER_PUBKEY, CONTACT_DECISIONS_KIND]).count()) >= 1);
});

test("миграция: битый/чужой документ не применяется и не роняет остальные", async () => {
	const relay = createFakeRelay();
	const { runtime } = device(relay);
	await runtime.load();
	const good = buildDecisionsEvent(OWNER_PRIV, new Map([[BOB_PUBKEY, { s: "rejected", at: 100 }]]), 100);
	const foreign = buildDecisionsEvent(BOB_PRIV, new Map([[ALICE_PUBKEY, { s: "blocked", at: 100 }]]), 100);
	const broken = { ...good, content: "мусор" };
	await runtime.applyDecisionEvents([broken, foreign, good]);
	assert.equal(runtime.getPeerState(BOB_PUBKEY).name, "REJECTED_BY_ME");
	assert.equal(runtime.getPeerState(ALICE_PUBKEY), null);
});

test("republishMuteList: тот же набор BLOCKED, закрытым списком", async () => {
	const relay = createFakeRelay();
	const { runtime } = device(relay);
	await runtime.load();
	await runtime.reconcileMuteList(new Set([BOB_PUBKEY, ALICE_PUBKEY]), 100);
	await runtime.republishMuteList();
	const mute = relay.events.find((e) => e.kind === 10000);
	assert.deepEqual(mute.tags, []);
	assert.deepEqual(new Set(parseMuteListEvent(mute, OWNER_PRIV)), new Set([BOB_PUBKEY, ALICE_PUBKEY]));
	assert.ok(mute.created_at > 100);
});

test("buildMuteListEvent пустой — тоже закрытый (никаких следов прошлых блокировок)", () => {
	const event = buildMuteListEvent(OWNER_PRIV, [], 5);
	assert.deepEqual(event.tags, []);
	assert.deepEqual(parseMuteListEvent(event, OWNER_PRIV), []);
});
