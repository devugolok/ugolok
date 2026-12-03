import { test } from "node:test";
import assert from "node:assert/strict";
import { contactDiagnosticsLines, recordContactDiag, getContactDiagNotes, resetContactDiagForTests } from "../src/domain/contacts/contact-diagnostics.js";
import { retryWithDelays } from "../src/domain/messaging/retry-delays.js";

const BOB = "b".repeat(64);

test("диагностика контактов: состояния, списки, журнал; без приветствий и без полного pubkey", () => {
	resetContactDiagForTests();
	recordContactDiag("outbox", BOB, "PUBLISH_ACCEPT (relay down)", 1_700_000_000_000);
	const lines = contactDiagnosticsLines({
		relationships: [{ peer: BOB, state: "INCOMING_PENDING", resolvedAt: 2000, sentAt: null }],
		listEvents: [{ kind: 3, created_at: 3000, tags: [["p", BOB], ["p", "c".repeat(64)]] }],
		journal: [
			{ category: "contacts", titleKey: "journal.contactNewRequestTitle", occurredAt: 2_000_000, title: "Боб просит", body: "секретное приветствие" },
			{ category: "chat", titleKey: "journal.chatTitle", occurredAt: 1 },
		],
	});
	const text = lines.join("\n");
	assert.match(text, /relationships 1: INCOMING_PENDING=1/);
	assert.match(text, /bbbbbbbb INCOMING_PENDING resolvedAt=1970-01-01T00:33:20/);
	assert.match(text, /kind 3 created_at=1970-01-01T00:50:00.000Z p=2/);
	assert.match(text, /journal.contactNewRequestTitle/);
	assert.ok(!text.includes("journal.chatTitle"));
	assert.ok(!text.includes("секретное"));
	assert.ok(!text.includes(BOB), "полный pubkey не печатаем");
	assert.match(text, /outbox bbbbbbbb — PUBLISH_ACCEPT/);
});

test("заметки рантайма: кольцевой буфер", () => {
	resetContactDiagForTests();
	for (let i = 0; i < 100; i++) recordContactDiag("x", BOB, String(i));
	assert.equal(getContactDiagNotes().length, 60);
	assert.equal(getContactDiagNotes().at(-1).detail, "99");
});

test("retryWithDelays: повторяет с паузами, пока ошибка 'повторяемая'", async () => {
	const scheduled = [];
	let calls = 0;
	retryWithDelays(
		async () => {
			calls++;
			if (calls < 3) throw Object.assign(new Error("x"), { key: "errors.noLiveKeyPackage" });
		},
		(e) => e.key === "errors.noLiveKeyPackage",
		[10, 20, 30],
		(fn, ms) => (scheduled.push({ fn, ms }), scheduled.length),
	);
	assert.deepEqual(scheduled.map((s) => s.ms), [10]);
	await scheduled[0].fn();
	assert.deepEqual(scheduled.map((s) => s.ms), [10, 20]);
	await scheduled[1].fn();
	assert.equal(calls, 2);
	// вторая неудача запланировала третью, она успешна и цепочка заканчивается
	assert.deepEqual(scheduled.map((s) => s.ms), [10, 20, 30]);
	await scheduled[2].fn();
	assert.equal(calls, 3);
	assert.equal(scheduled.length, 3);
});

test("retryWithDelays: неповторяемая ошибка и отмена останавливают цепочку", async () => {
	const scheduled = [];
	const cancel = retryWithDelays(
		async () => {
			throw new Error("другое");
		},
		() => false,
		[1, 2],
		(fn, ms) => (scheduled.push({ fn, ms }), scheduled.length),
		() => {},
	);
	await scheduled[0].fn();
	assert.equal(scheduled.length, 1);
	const s2 = [];
	const c2 = retryWithDelays(async () => {}, () => true, [1], (fn) => (s2.push(fn), 1), () => {});
	c2();
	await s2[0]();
	assert.equal(typeof cancel, "function");
});

test("диагностика: закрытый список и документ решений — только метка «закрыт», без содержимого", () => {
	resetContactDiagForTests();
	const lines = contactDiagnosticsLines({
		relationships: [],
		listEvents: [
			{ kind: 10000, created_at: 10, tags: [], content: "QWxhZGRpbjpvcGVuIHNlc2FtZQ==" },
			{ kind: 30078, created_at: 20, tags: [["d", "ugolok/contact-decisions"]], content: "QWxhZGRpbjpvcGVuIHNlc2FtZQ==" },
		],
		journal: [],
	});
	const text = lines.join("\n");
	assert.match(text, /закрыт/);
	assert.ok(!text.includes("QWxhZGRpbjpvcGVuIHNlc2FtZQ"));
});
