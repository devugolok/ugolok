import { test } from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey } from "nostr-tools/pure";
import { encrypt } from "../src/core/crypto/nip44.js";
import { wrap, unwrap } from "../src/core/crypto/nip59.js";

function giftWrapSeal(seal, recipientPk) {
	const ephemeral = generateSecretKey();
	return finalizeEvent(
		{
			kind: 1059,
			content: encrypt(JSON.stringify(seal), ephemeral, recipientPk),
			created_at: Math.floor(Date.now() / 1000),
			tags: [["p", recipientPk]],
		},
		ephemeral,
	);
}

test("wrap: возвращает событие kind 1059 (gift wrap)", () => {
	const aliceSk = generateSecretKey();
	const bobPk = getPublicKey(generateSecretKey());
	const wrapped = wrap({ kind: 14, content: "hi", tags: [] }, aliceSk, bobPk);
	assert.equal(wrapped.kind, 1059);
	assert.ok(wrapped.id);
	assert.ok(wrapped.sig);
});

test("wrap: pubkey обёртки — ЭФЕМЕРНЫЙ, не совпадает с реальным pubkey отправителя (приватность метаданных)", () => {
	const aliceSk = generateSecretKey();
	const alicePk = getPublicKey(aliceSk);
	const bobPk = getPublicKey(generateSecretKey());
	const wrapped = wrap({ kind: 14, content: "hi", tags: [] }, aliceSk, bobPk);
	assert.notEqual(wrapped.pubkey, alicePk);
});

test("wrap+unwrap: round-trip восстанавливает исходный rumor (content, реальный pubkey автора)", () => {
	const aliceSk = generateSecretKey();
	const alicePk = getPublicKey(aliceSk);
	const bobSk = generateSecretKey();
	const bobPk = getPublicKey(bobSk);

	const wrapped = wrap({ kind: 14, content: "hello bob", tags: [["p", bobPk]] }, aliceSk, bobPk);
	const rumor = unwrap(wrapped, bobSk);

	assert.equal(rumor.content, "hello bob");
	assert.equal(rumor.kind, 14);
	assert.equal(rumor.pubkey, alicePk, "rumor.pubkey совпадает с ключом, которым подписана печать");
});

test("unwrap: слух с чужим pubkey отвергается, даже если печать подписана своим ключом", () => {
	const aliceSk = generateSecretKey();
	const alicePk = getPublicKey(aliceSk);
	const mallorySk = generateSecretKey();
	const bobSk = generateSecretKey();
	const bobPk = getPublicKey(bobSk);
	const now = Math.floor(Date.now() / 1000);
	const rumor = {
		kind: 444,
		content: "welcome",
		created_at: now,
		tags: [["contact", alicePk], ["gen", "9"]],
		pubkey: alicePk,
	};
	rumor.id = getEventHash(rumor);
	const seal = finalizeEvent(
		{
			kind: 13,
			content: encrypt(JSON.stringify(rumor), mallorySk, bobPk),
			created_at: now,
			tags: [],
		},
		mallorySk,
	);
	assert.notEqual(seal.pubkey, rumor.pubkey);
	assert.throws(() => unwrap(giftWrapSeal(seal, bobPk), bobSk), /pubkey слуха/);
});

test("unwrap: печать без годной подписи отвергается", () => {
	const aliceSk = generateSecretKey();
	const alicePk = getPublicKey(aliceSk);
	const bobSk = generateSecretKey();
	const bobPk = getPublicKey(bobSk);
	const now = Math.floor(Date.now() / 1000);
	const rumor = { kind: 14, content: "hi", created_at: now, tags: [], pubkey: alicePk };
	rumor.id = getEventHash(rumor);
	const seal = finalizeEvent(
		{
			kind: 13,
			content: encrypt(JSON.stringify(rumor), aliceSk, bobPk),
			created_at: now,
			tags: [],
		},
		aliceSk,
	);
	seal.sig = "0".repeat(128);
	assert.throws(() => unwrap(giftWrapSeal(seal, bobPk), bobSk), /печать/);
});

test("unwrap: слух с подменённым id отвергается", () => {
	const aliceSk = generateSecretKey();
	const alicePk = getPublicKey(aliceSk);
	const bobSk = generateSecretKey();
	const bobPk = getPublicKey(bobSk);
	const now = Math.floor(Date.now() / 1000);
	const rumor = {
		kind: 14,
		content: "hello",
		created_at: now,
		tags: [],
		pubkey: alicePk,
	};
	rumor.id = "f".repeat(64);
	const seal = finalizeEvent(
		{
			kind: 13,
			content: encrypt(JSON.stringify(rumor), aliceSk, bobPk),
			created_at: now,
			tags: [],
		},
		aliceSk,
	);
	assert.equal(seal.pubkey, rumor.pubkey);
	assert.throws(() => unwrap(giftWrapSeal(seal, bobPk), bobSk), /id слуха/);
});

test("unwrap: чужим (не адресата) ключом не разворачивается", () => {
	const aliceSk = generateSecretKey();
	const bobPk = getPublicKey(generateSecretKey());
	const eveSk = generateSecretKey();
	const wrapped = wrap({ kind: 14, content: "secret", tags: [] }, aliceSk, bobPk);
	assert.throws(() => unwrap(wrapped, eveSk));
});

test("wrap: два вызова с тем же rumor дают разные wrap (эфемерный ключ + случайный created_at каждый раз)", () => {
	const aliceSk = generateSecretKey();
	const bobPk = getPublicKey(generateSecretKey());
	const rumorTemplate = { kind: 14, content: "same content", tags: [] };
	const w1 = wrap(rumorTemplate, aliceSk, bobPk);
	const w2 = wrap(rumorTemplate, aliceSk, bobPk);
	assert.notEqual(w1.id, w2.id);
	assert.notEqual(w1.pubkey, w2.pubkey, "разные эфемерные ключи на каждый wrap");
});
