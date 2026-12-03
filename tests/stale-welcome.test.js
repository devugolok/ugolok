// Живой случай 2026-11-04: свежая установка, а Welcome собран на старый kind 443.
// ts-mls joinGroup бросает ValidationError("No matching secret found") —
// приватной половины того пакета на устройстве нет. Приём не должен показывать
// сырой английский текст и не должен стирать заявку. «Начать заново» собирает
// разговор на текущем ключе собеседника и только тогда снимает заявку.
import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createOwnKeyPackage } from "../src/core/crypto/mls-session.js";
import { ensureChatEstablished, computeGroupId } from "../src/domain/messaging/chat.js";
import { acceptInboxRequest, listInboxRequests, storeInboxRequest } from "../src/domain/messaging/inbox-requests.js";
import { DomainError } from "../src/domain/errors.js";
import { isRetiredKeyWelcomeError } from "../src/domain/messaging/welcome-error.js";
import { unwrap as nip59Unwrap } from "../src/core/crypto/nip59.js";
import { toEncryptedRow } from "../src/core/store/encrypted-table.js";
import { OWN_KEY_PACKAGE_PLAINTEXT_FIELDS } from "../src/core/store/table-fields.js";
import { restartInboxConversationAction } from "../src/ui/signals/chats.js";
import { errorMessage, setLocale, t } from "../src/ui/signals/i18n.js";
import { personLabel } from "../src/ui/person-label.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const STRANGER_PRIV = new Uint8Array(32).fill(9);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const STRANGER_PUB = bytesToHex(getPublicKey(STRANGER_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

function decodeWelcome(content) {
	return Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
}

async function putOwnKeyPackage(keyPackage) {
	await db.table("ownKeyPackage").put(toEncryptedRow({
		ownerPubkey: ALICE_PUB,
		publicPackage: keyPackage.publicPackage,
		privatePackage: keyPackage.privatePackage,
		wireBytes: keyPackage.wireBytes,
	}, OWN_KEY_PACKAGE_PLAINTEXT_FIELDS, DB_KEY));
}

before(async () => {
	await db.open();
});

beforeEach(async () => {
	setLocale("ru");
	await db.table("inboxRequests").clear();
	await db.table("mlsGroups").clear();
	await db.table("ownKeyPackage").clear();
	await db.table("knownContactDevices").clear();
	await db.table("chatGeneration").clear();
	await db.table("pendingOutgoingMessages").clear();
	await db.table("journalEntries").clear();
});

after(() => {
	db.close();
});

test("сырой текст библиотеки узнаётся и переводится, а не показывается как есть", () => {
	const raw = Object.assign(new Error("No matching secret found"), { name: "ValidationError" });
	assert.equal(isRetiredKeyWelcomeError(raw), true);
	assert.equal(errorMessage(raw), t("errors.welcomeForRetiredKey"));
	assert.equal(errorMessage(raw).includes("No matching secret"), false);
});

test("профиля нет — подпись «Без профиля» и короткий npub, а не голый обрубок", () => {
	const absent = personLabel(ALICE_PUB, null);
	assert.equal(absent.isNpub, true);
	assert.match(absent.text, /^Без профиля · npub/);
	const pending = personLabel(ALICE_PUB, undefined);
	assert.equal(pending.text.includes("Без профиля"), false, "ещё не спрашивали — не утверждаем, что профиля нет");
	assert.equal(personLabel(ALICE_PUB, { name: "Алиса" }).text, "Алиса");
});

test("acceptInboxRequest: Welcome на старый ключ — DomainError, заявка и группа целы", async () => {
	const liveForSender = await createOwnKeyPackage(ALICE_PUB, "alice-old");
	const current = await createOwnKeyPackage(ALICE_PUB, "alice-fresh");
	await putOwnKeyPackage(liveForSender);

	let welcomeGiftWrap;
	const publish = async (event) => {
		if (event.kind === 1059) welcomeGiftWrap = event;
		return { ok: true };
	};
	await ensureChatEstablished(STRANGER_PUB, STRANGER_PRIV, DB_KEY, ALICE_PUB, publish, async () => new Map([["alice-old", { wireBytes: liveForSender.wireBytes, createdAt: 1000 }]]));
	await db.table("mlsGroups").clear();

	const rumor = nip59Unwrap(welcomeGiftWrap, ALICE_PRIV);
	await storeInboxRequest(ALICE_PUB, DB_KEY, STRANGER_PUB, decodeWelcome(rumor.content), rumor.created_at, 0);
	// Свежая установка: в базе уже другой KeyPackage, приватной половины старого нет.
	await putOwnKeyPackage(current);

	await assert.rejects(
		() => acceptInboxRequest(ALICE_PUB, DB_KEY, STRANGER_PUB),
		(err) => {
			assert.equal(err instanceof DomainError, true);
			assert.equal(err.key, "errors.welcomeForRetiredKey");
			assert.equal(String(err.message).includes("No matching secret"), false);
			assert.equal(errorMessage(err), t("errors.welcomeForRetiredKey"));
			return true;
		},
	);

	const inbox = await listInboxRequests(ALICE_PUB, DB_KEY);
	assert.equal(inbox.length, 1, "заявка остаётся — иначе нечего начать заново");
	assert.equal(inbox[0].unreadable, true);
	assert.equal(await db.table("mlsGroups").count(), 0, "неудачный join не пишет группу");
});

test("начать заново: группа на текущем ключе собеседника, мёртвая заявка снята", async () => {
	const strangerKp = await createOwnKeyPackage(STRANGER_PUB, "stranger-only");
	await storeInboxRequest(ALICE_PUB, DB_KEY, STRANGER_PUB, new Uint8Array([1, 2, 3]), 100, 0, { unreadable: true });

	const fetchDeviceKeyPackages = async (pubkey) => {
		if (pubkey === STRANGER_PUB) return new Map([["stranger-only", { wireBytes: strangerKp.wireBytes, createdAt: 2000 }]]);
		return new Map();
	};
	let published = 0;
	const publish = async () => {
		published += 1;
		return { ok: true };
	};
	await restartInboxConversationAction(ALICE_PUB, ALICE_PRIV, DB_KEY, STRANGER_PUB, publish, fetchDeviceKeyPackages, async () => {});

	assert.equal((await listInboxRequests(ALICE_PUB, DB_KEY)).length, 0);
	const groupIdHex = bytesToHex(computeGroupId(ALICE_PUB, STRANGER_PUB));
	assert.ok(await db.table("mlsGroups").get([ALICE_PUB, groupIdHex]), "разговор создан заново");
	assert.ok(published > 0, "собеседнику ушло новое приглашение");
});
