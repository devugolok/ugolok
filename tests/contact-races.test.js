import { test } from "node:test";
import assert from "node:assert/strict";
import { reduce, reconcileList } from "../src/domain/contacts/contact-fsm.js";

// Гонки контактов (живая проверка 2026-10-26): 3001 в журнале и тост, а «Входящие» пусто.
// Причина: NONE + REMOTE_REQUEST оставлял прежний (старый) resolvedAt, и более старый 3014/3005
// сбрасывал входящую заявку в NONE.

const PEER = "peer-pubkey";
const none = (resolvedAt = 0) => ({ name: "NONE", peerPubkey: PEER, resolvedAt, greeting: null });

function run(state, events) {
	let s = state;
	for (const e of events) s = reduce(s, { ...e, peer: PEER }).state;
	return s;
}

test("3001, затем более старый 3014: входящая заявка остаётся", () => {
	const s = run(none(0), [
		{ type: "REMOTE_REQUEST", greeting: "", createdAt: 2000 },
		{ type: "REMOTE_REMOVED", createdAt: 1500 },
	]);
	assert.equal(s.name, "INCOMING_PENDING");
	assert.equal(s.resolvedAt, 2000);
});

test("3001, затем более старый 3005 (отмена прошлой заявки): входящая остаётся", () => {
	const s = run(none(0), [
		{ type: "REMOTE_REQUEST", greeting: "", createdAt: 2000 },
		{ type: "REMOTE_CANCEL", createdAt: 1999 },
	]);
	assert.equal(s.name, "INCOMING_PENDING");
});

test("обратный порядок: старый 3014, затем 3001 — входящая появляется", () => {
	const s = run(none(0), [
		{ type: "REMOTE_REMOVED", createdAt: 1500 },
		{ type: "REMOTE_REQUEST", greeting: "", createdAt: 2000 },
	]);
	assert.equal(s.name, "INCOMING_PENDING");
	assert.equal(s.resolvedAt, 2000);
});

test("повтор той же заявки и более старой заявки не меняет метку", () => {
	const s = run(none(0), [
		{ type: "REMOTE_REQUEST", greeting: "a", createdAt: 2000 },
		{ type: "REMOTE_REQUEST", greeting: "b", createdAt: 2000 },
		{ type: "REMOTE_REQUEST", greeting: "c", createdAt: 1000 },
	]);
	assert.equal(s.name, "INCOMING_PENDING");
	assert.equal(s.greeting, "a");
	assert.equal(s.resolvedAt, 2000);
});

test("более поздний 3005 отменяет входящую, как раньше", () => {
	const s = run(none(0), [
		{ type: "REMOTE_REQUEST", greeting: "", createdAt: 2000 },
		{ type: "REMOTE_CANCEL", createdAt: 2001 },
	]);
	assert.equal(s.name, "NONE");
});

test("resolvedAt новее заявки не откатывается назад", () => {
	const r = reduce(none(3000), { type: "REMOTE_REQUEST", peer: PEER, greeting: "", createdAt: 3500 });
	assert.equal(r.state.resolvedAt, 3500);
	const old = reduce(none(3000), { type: "REMOTE_REQUEST", peer: PEER, greeting: "", createdAt: 2000 });
	assert.equal(old.state.name, "NONE", "старая заявка после решения игнорируется");
});

test("REJECTED_BY_ME + новая заявка: метка заявки, старый 3014 не сбрасывает", () => {
	const s = run({ name: "REJECTED_BY_ME", peerPubkey: PEER, resolvedAt: 1000, greeting: null }, [
		{ type: "REMOTE_REQUEST", greeting: "", createdAt: 2000 },
		{ type: "REMOTE_REMOVED", createdAt: 1500 },
	]);
	assert.equal(s.name, "INCOMING_PENDING");
});

test("reconcileList: контакт, решённый в ту же секунду, что и created_at списка, не удаляется", () => {
	const rels = new Map([[PEER, { name: "CONTACT", peerPubkey: PEER, resolvedAt: 5000, greeting: null }]]);
	const r = reconcileList(rels, "contacts", new Set(), 5000);
	assert.equal(r.relationships.get(PEER).name, "CONTACT");
	assert.deepEqual(r.commands, []);
});

test("reconcileList: контакт, решённый раньше списка, удаляется", () => {
	const rels = new Map([[PEER, { name: "CONTACT", peerPubkey: PEER, resolvedAt: 4999, greeting: null }]]);
	const r = reconcileList(rels, "contacts", new Set(), 5000);
	assert.equal(r.relationships.get(PEER).name, "NONE");
});

test("reconcileList: контакт, решённый позже списка, не удаляется", () => {
	const rels = new Map([[PEER, { name: "CONTACT", peerPubkey: PEER, resolvedAt: 5001, greeting: null }]]);
	const r = reconcileList(rels, "contacts", new Set(), 5000);
	assert.equal(r.relationships.get(PEER).name, "CONTACT");
});
