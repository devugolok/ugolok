import { test } from "node:test";
import assert from "node:assert/strict";
import { verify } from "../src/core/crypto/sign.js";
import {
	buildContactListEvent,
	parseContactListEvent,
	addContact,
	removeContact,
	buildMuteListEvent,
	parseMuteListEvent,
	muteListHasPublicItems,
	isBlocked,
} from "../src/domain/contacts/contacts.js";
import { sign } from "../src/core/crypto/sign.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { encrypt as nip44Encrypt } from "../src/core/crypto/nip44.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const PRIV_KEY = new Uint8Array(32).fill(7);

test("buildContactListEvent: kind 3 (NIP-02), валидная подпись, теги 'p' по одному на pubkey", () => {
	const pubkeys = ["alice-pk", "bob-pk"];
	const event = buildContactListEvent(PRIV_KEY, pubkeys);
	assert.equal(event.kind, 3);
	assert.equal(verify(event), true);
	assert.deepEqual(
		event.tags.filter((t) => t[0] === "p"),
		[["p", "alice-pk"], ["p", "bob-pk"]],
	);
});

test("buildContactListEvent: явный createdAt переопределяет Date.now() (для монотонности при частых публикациях)", () => {
	const event = buildContactListEvent(PRIV_KEY, ["alice-pk"], 12345);
	assert.equal(event.created_at, 12345);
	assert.equal(verify(event), true);
});

test("parseContactListEvent: round-trip своего же события", () => {
	const pubkeys = ["a", "b", "c"];
	const event = buildContactListEvent(PRIV_KEY, pubkeys);
	assert.deepEqual(parseContactListEvent(event), pubkeys);
});

test("parseContactListEvent: игнорирует посторонние теги, берёт только 'p'", () => {
	const foreignEvent = { tags: [["e", "someid"], ["p", "x"], ["d", "irrelevant"]] };
	assert.deepEqual(parseContactListEvent(foreignEvent), ["x"]);
});

test("addContact: добавляет новый pubkey", () => {
	assert.deepEqual(addContact(["a"], "b"), ["a", "b"]);
});

test("addContact: идемпотентно — уже существующий pubkey не дублируется", () => {
	assert.deepEqual(addContact(["a", "b"], "b"), ["a", "b"]);
});

test("addContact: не мутирует исходный массив", () => {
	const original = ["a"];
	addContact(original, "b");
	assert.deepEqual(original, ["a"]);
});

test("removeContact: удаляет существующий pubkey", () => {
	assert.deepEqual(removeContact(["a", "b", "c"], "b"), ["a", "c"]);
});

test("removeContact: отсутствующий pubkey — без изменений, не бросает", () => {
	assert.deepEqual(removeContact(["a", "b"], "z"), ["a", "b"]);
});

test("removeContact: не мутирует исходный массив", () => {
	const original = ["a", "b"];
	removeContact(original, "b");
	assert.deepEqual(original, ["a", "b"]);
});

test("buildMuteListEvent: kind 10000 (NIP-51 Mute List), валидная подпись", () => {
	const pubkeys = ["evil-pk"];
	const event = buildMuteListEvent(PRIV_KEY, pubkeys);
	assert.equal(event.kind, 10000);
	assert.equal(verify(event), true);
	// Закрытый список (NIP-51 private items): публичных тегов нет вовсе,
	// заблокированный pubkey не виден в событии открытым текстом.
	assert.deepEqual(event.tags, []);
	assert.ok(!event.content.includes("evil-pk"));
	assert.ok(!JSON.stringify(event).includes("evil-pk"));
	assert.deepEqual(parseMuteListEvent(event, PRIV_KEY), ["evil-pk"]);
	assert.equal(muteListHasPublicItems(event), false);
});

test("buildMuteListEvent: явный createdAt переопределяет Date.now()", () => {
	const event = buildMuteListEvent(PRIV_KEY, ["evil-pk"], 54321);
	assert.equal(event.created_at, 54321);
	assert.equal(verify(event), true);
});

test("parseMuteListEvent: round-trip своего же события", () => {
	const pubkeys = ["x", "y"];
	const event = buildMuteListEvent(PRIV_KEY, pubkeys);
	assert.deepEqual(parseMuteListEvent(event, PRIV_KEY), pubkeys);
});

test("parseMuteListEvent: старый публичный список (p-теги, пустой content) читается и без ключа", () => {
	const legacy = sign({ kind: 10000, tags: [["p", "old-a"], ["p", "old-b"]], content: "", created_at: 100 }, PRIV_KEY);
	assert.deepEqual(parseMuteListEvent(legacy), ["old-a", "old-b"]);
	assert.deepEqual(parseMuteListEvent(legacy, PRIV_KEY), ["old-a", "old-b"]);
	assert.equal(muteListHasPublicItems(legacy), true);
});

test("parseMuteListEvent: смешанный список — публичные p-теги ∪ закрытые, без дублей", () => {
	const own = bytesToHex(getPublicKey(PRIV_KEY));
	const content = nip44Encrypt(JSON.stringify([["p", "b"], ["p", "c"], ["e", "skip"]]), PRIV_KEY, own);
	const mixed = sign({ kind: 10000, tags: [["p", "a"], ["p", "b"]], content, created_at: 100 }, PRIV_KEY);
	assert.deepEqual(parseMuteListEvent(mixed, PRIV_KEY), ["a", "b", "c"]);
});

test("parseMuteListEvent: закрытый список без ключа или чужим ключом — ошибка, а не «пустой список»", () => {
	const event = buildMuteListEvent(PRIV_KEY, ["x"]);
	assert.throws(() => parseMuteListEvent(event), /без ключа/);
	assert.throws(() => parseMuteListEvent(event, new Uint8Array(32).fill(8)));
	const garbage = sign({ kind: 10000, tags: [], content: "не шифротекст", created_at: 1 }, PRIV_KEY);
	assert.throws(() => parseMuteListEvent(garbage, PRIV_KEY));
});

test("isBlocked: true для заблокированного pubkey", () => {
	assert.equal(isBlocked(["evil-pk"], "evil-pk"), true);
});

test("isBlocked: false для незнакомого pubkey", () => {
	assert.equal(isBlocked(["evil-pk"], "friend-pk"), false);
});

test("isBlocked: false на пустом списке", () => {
	assert.equal(isBlocked([], "anyone"), false);
});
