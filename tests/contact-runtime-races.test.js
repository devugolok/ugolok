import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { unwrap as nip59Unwrap, wrap as nip59Wrap } from "../src/core/crypto/nip59.js";
import { createContactRuntime } from "../src/domain/contacts/contact-runtime.js";
import { buildContactRequestRumor, buildContactRemovedRumor, buildAcquaintCancelledRumor } from "../src/domain/contacts/requests.js";
import { parseContactListEvent } from "../src/domain/contacts/contacts.js";

const OWNER_PRIV = new Uint8Array(32).fill(5);
const OWNER = bytesToHex(getPublicKey(OWNER_PRIV));
const BOB_PRIV = new Uint8Array(32).fill(7);
const BOB = bytesToHex(getPublicKey(BOB_PRIV));
const CAROL_PRIV = new Uint8Array(32).fill(11);
const CAROL = bytesToHex(getPublicKey(CAROL_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});
beforeEach(async () => {
	for (const t of ["contacts", "blockedContacts", "contactRequests", "contactRelationships", "outbox"]) await db.table(t).clear();
});
after(() => db.close());

function rumorFrom(priv, template) {
	return nip59Unwrap(nip59Wrap(template, priv, OWNER), OWNER_PRIV);
}

function make(extra = {}) {
	const published = [];
	const outbox = [];
	const runtime = createContactRuntime({
		ownerPubkey: OWNER,
		privKey: OWNER_PRIV,
		dbKey: DB_KEY,
		publish: async (event) => {
			published.push(event);
			return { ok: true };
		},
		onStateChange: () => {},
		onJournal: () => {},
		onOutbox: (n) => outbox.push(n),
		...extra,
	});
	return { runtime, published, outbox };
}

test("3001, затем более старый 3014 того же человека: во «Входящих» остаётся заявка (в т.ч. после перезагрузки)", async () => {
	const { runtime } = make();
	await runtime.load();
	await runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, buildContactRequestRumor("", 2000)));
	await runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, buildContactRemovedRumor(1500)));
	await runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, buildAcquaintCancelledRumor(1900)));
	assert.equal(runtime.getPeerState(BOB).name, "INCOMING_PENDING");

	const again = make();
	await again.runtime.load();
	assert.equal(again.runtime.getPeerState(BOB).name, "INCOMING_PENDING");
	assert.equal(again.runtime.getPeerState(BOB).resolvedAt, 2000);
});

test("два согласия подряд при медленной публикации: kind 3 уходят по порядку, второй список содержит обоих", async () => {
	const { runtime, published } = make({
		publish: async (event) => {
			// первая публикация медленная
			if (event.kind === 1059 && published.length === 0) await new Promise((r) => setTimeout(r, 40));
			published.push(event);
			return { ok: true };
		},
	});
	await runtime.load();
	await runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, buildContactRequestRumor("", 100)));
	await runtime.handleIncomingRumor(rumorFrom(CAROL_PRIV, buildContactRequestRumor("", 101)));
	await Promise.all([runtime.accept(BOB), runtime.accept(CAROL)]);

	const lists = published.filter((e) => e.kind === 3);
	assert.equal(lists.length, 2);
	assert.ok(lists[0].created_at < lists[1].created_at, "created_at строго растёт в порядке публикации");
	assert.deepEqual(new Set(parseContactListEvent(lists[0])), new Set([BOB]));
	assert.deepEqual(new Set(parseContactListEvent(lists[1])), new Set([BOB, CAROL]));
});

test("accept в outbox: onOutbox сообщает, что и почему ушло в очередь; действие возвращает результат", async () => {
	const { runtime, outbox } = make({ publish: async () => ({ ok: false, reason: "relay down" }) });
	await runtime.load();
	await runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, buildContactRequestRumor("", 100)));
	const res = await runtime.accept(BOB);
	assert.equal(res.state, "CONTACT");
	assert.equal(res.queued.length, 2);
	assert.deepEqual(res.queued.map((q) => q.command).sort(), ["PUBLISH_ACCEPT", "UPDATE_CONTACTS_LIST"]);
	assert.equal(outbox.length, 1);
	assert.equal(outbox[0].peer, BOB);
	assert.ok(outbox[0].items[0].reason.includes("relay down"));
	assert.equal((await db.table("outbox").toArray()).length, 2);
});

test("доставка без очереди: onOutbox не вызывается", async () => {
	const { runtime, outbox } = make();
	await runtime.load();
	await runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, buildContactRequestRumor("", 100)));
	const res = await runtime.accept(BOB);
	assert.deepEqual(res.queued, []);
	assert.equal(outbox.length, 0);
});

test("зависшая публикация: по таймауту уходит в outbox, цепочка не блокируется", async () => {
	const { runtime, outbox } = make({ publishTimeoutMs: 30, publish: async () => new Promise(() => {}) });
	await runtime.load();
	await runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, buildContactRequestRumor("", 100)));
	const res = await runtime.accept(BOB);
	assert.equal(res.queued.length, 2);
	assert.equal(outbox.length, 1);
	assert.equal(runtime.getPeerState(BOB).name, "CONTACT");
});

test("reconcileContactList: старый kind 3, пришедший после нового, не применяется", async () => {
	const { runtime } = make();
	await runtime.load();
	assert.equal(await runtime.reconcileContactList(new Set([BOB, CAROL]), 6000), true);
	assert.equal(await runtime.reconcileContactList(new Set([BOB]), 5000), false);
	assert.equal(runtime.getPeerState(CAROL).name, "CONTACT");
	assert.equal(await runtime.reconcileContactList(new Set([BOB]), 6000), true, "повтор той же секунды — идемпотентен");
});

test("reconcileContactList: контакт, принятый в ту же секунду, что и created_at списка без него, остаётся", async () => {
	const { runtime } = make();
	await runtime.load();
	await runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, buildContactRequestRumor("", 100)));
	await runtime.accept(BOB);
	const resolvedAt = runtime.getPeerState(BOB).resolvedAt;
	await runtime.reconcileContactList(new Set(), resolvedAt);
	assert.equal(runtime.getPeerState(BOB).name, "CONTACT");
});

test("snapshot: pubkey, состояние, метки; без приветствий", async () => {
	const { runtime } = make();
	await runtime.load();
	await runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, buildContactRequestRumor("секрет-приветствие", 100)));
	const snap = runtime.snapshot();
	assert.deepEqual(snap, [{ peer: BOB, state: "INCOMING_PENDING", resolvedAt: 100, sentAt: null }]);
	assert.ok(!JSON.stringify(snap).includes("секрет"));
});

test("запрос → согласие → удаление → новый запрос → перезагрузка: итоговое состояние сохраняется", async () => {
	const a = make();
	await a.runtime.load();
	await a.runtime.sendRequest(BOB, "hi");
	const t = Math.floor(Date.now() / 1000) + 10;
	await a.runtime.handleIncomingRumor(rumorFrom(BOB_PRIV, { kind: 3004, created_at: t, tags: [], content: "" }));
	assert.equal(a.runtime.getPeerState(BOB).name, "CONTACT");
	await a.runtime.removeContact(BOB);
	assert.equal(a.runtime.getPeerState(BOB).name, "NONE");
	await a.runtime.sendRequest(BOB, "again");
	assert.equal(a.runtime.getPeerState(BOB).name, "OUTGOING_PENDING");
	const b = make();
	await b.runtime.load();
	assert.equal(b.runtime.getPeerState(BOB).name, "OUTGOING_PENDING");
});
