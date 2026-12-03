// NAY-100. После удаления чата коммиттер пишет заново. У собеседника старая
// группа ещё жива. Новый Welcome и первое сообщение kind 445 приходят в любом
// порядке. Сообщение обязано открыться, старый чат у удалившего не возвращается.
import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { unwrap as nip59Unwrap } from "../src/core/crypto/nip59.js";
import { fromEncryptedRow } from "../src/core/store/encrypted-table.js";
import {
	acceptWelcome,
	ensureChatEstablished,
	ensureOwnKeyPackagePublished,
	getChatHistory,
	receiveGroupMessageEvent,
	sendMessage,
} from "../src/domain/messaging/chat.js";
import { deleteChatForever } from "../src/domain/messaging/chat-delete.js";
import { getChatTombstone } from "../src/domain/messaging/chat-tombstone.js";
import { sendChatMessageAction } from "../src/ui/signals/chats.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const BOB_PRIV = new Uint8Array(32).fill(2);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB_PUB = bytesToHex(getPublicKey(BOB_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});

beforeEach(async () => {
	for (const name of [
		"ownKeyPackage",
		"mlsGroups",
		"messages",
		"outbox",
		"knownContactDevices",
		"knownDevices",
		"contactRelationships",
		"pendingOutgoingMessages",
		"processedGroupEvents",
		"chatActivity",
		"chatGeneration",
		"chatTombstones",
		"chatSyncState",
		"peerCursors",
		"peerPresence",
		"inboxRequests",
	]) {
		await db.table(name).clear();
	}
});

after(() => {
	db.close();
});

function welcomeFrom(published, recipientPriv) {
	const gift = published.filter((event) => event.kind === 1059).at(-1);
	assert.ok(gift, "Welcome обязан быть опубликован");
	const rumor = nip59Unwrap(gift, recipientPriv);
	const gen = rumor.tags.find((tag) => tag[0] === "gen");
	return {
		bytes: Uint8Array.from(atob(rumor.content), (char) => char.charCodeAt(0)),
		generation: gen ? Number(gen[1]) || 0 : 0,
	};
}

async function bobPackage() {
	const row = fromEncryptedRow(await db.table("ownKeyPackage").get(BOB_PUB), DB_KEY);
	return row.wireBytes;
}

async function setupTalkingPair() {
	await ensureOwnKeyPackagePublished(BOB_PUB, BOB_PRIV, DB_KEY, async () => ({ ok: true }));
	const published = [];
	const publish = async (event) => {
		published.push(event);
		return { ok: true };
	};
	const fetchDeviceKeyPackages = async () => new Map([["bob", { wireBytes: await bobPackage(), createdAt: 1000 }]]);
	await ensureChatEstablished(ALICE_PUB, ALICE_PRIV, DB_KEY, BOB_PUB, publish, fetchDeviceKeyPackages);
	const first = welcomeFrom(published, BOB_PRIV);
	await acceptWelcome(BOB_PUB, DB_KEY, ALICE_PUB, first.bytes, first.generation);
	const hello = [];
	const helloAt = Math.floor(Date.now() / 1000) - 3600;
	await sendMessage(ALICE_PUB, ALICE_PRIV, DB_KEY, BOB_PUB, "hello", 1, async (event) => {
		hello.push(event);
		return { ok: true };
	}, undefined, undefined, helloAt);
	const received = await receiveGroupMessageEvent(BOB_PUB, BOB_PRIV, DB_KEY, hello.find((event) => event.kind === 445), async () => ({ ok: true }));
	assert.equal(received?.text, "hello");
	return { publish, published, fetchDeviceKeyPackages };
}

test("после удаления первое сообщение новой группы доходит, даже если kind 445 пришёл раньше нового Welcome", async () => {
	const { published, fetchDeviceKeyPackages } = await setupTalkingPair();
	const beforeDelete = published.length;
	await deleteChatForever(ALICE_PUB, DB_KEY, BOB_PUB, Math.floor(Date.now() / 1000) - 60);
	const tomb = await getChatTombstone(ALICE_PUB, BOB_PUB);
	assert.ok(tomb.generation > 0);

	const sent = [];
	const publish = async (event) => {
		sent.push(event);
		published.push(event);
		return { ok: true };
	};
	const result = await sendChatMessageAction(
		ALICE_PUB,
		ALICE_PRIV,
		DB_KEY,
		BOB_PUB,
		"fresh",
		2,
		publish,
		fetchDeviceKeyPackages,
		async () => {},
	);
	assert.notEqual(result?.status, "awaiting_committer");
	const live = sent.find((event) => event.kind === 445);
	assert.ok(live, "первое сообщение новой группы опубликовано");
	const welcome = welcomeFrom(published.slice(beforeDelete), BOB_PRIV);
	assert.ok(welcome.generation > tomb.generation - 1);

	let early;
	try {
		early = await receiveGroupMessageEvent(BOB_PUB, BOB_PRIV, DB_KEY, live, async () => ({ ok: true }));
	} catch (error) {
		early = error;
	}
	const marked = await db.table("processedGroupEvents").get([BOB_PUB, live.id]);
	await acceptWelcome(BOB_PUB, DB_KEY, ALICE_PUB, welcome.bytes, welcome.generation);
	const bobGroup = fromEncryptedRow(
		await db.table("mlsGroups").where("ownerPubkey").equals(BOB_PUB).first(),
		DB_KEY,
	);
	assert.equal(bobGroup.generation, welcome.generation, "старая группа заменена новым Welcome");

	const late = await receiveGroupMessageEvent(BOB_PUB, BOB_PRIV, DB_KEY, live, async () => ({ ok: true }));
	const history = await getChatHistory(BOB_PUB, ALICE_PUB, DB_KEY);
	assert.ok(
		history.some((row) => row.text === "fresh"),
		`Боб не увидел fresh. ранний приём: ${early instanceof Error ? early.name + " " + early.message : JSON.stringify(early)}, помечено: ${Boolean(marked)}, повтор: ${JSON.stringify(late)}, история: ${history.map((row) => row.text).join(",")}`,
	);
	const aliceHistory = await getChatHistory(ALICE_PUB, BOB_PUB, DB_KEY);
	assert.deepEqual(aliceHistory.map((row) => row.text), ["fresh"], "у удалившего старые сообщения не вернулись");
});
