import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createChannel, receiveChannelKeyGrant } from "../src/domain/content/channel.js";
import { decryptChannelContent, encryptChannelKeyGrant } from "../src/core/crypto/channel-key.js";
import {
	createDraftPost,
	updateDraftPost,
	editPost,
	publishPost,
	archivePost,
	unpublishPost,
	deletePost,
	receivePost,
	receivePostDeletion,
	listChannelPosts,
	republishAllPostsUnderCurrentKey,
	setPostDue,
	clearPostDue,
	setPostDone,
	makePostTask,
	unmakePostTask,
	setPostTags,
	listDueRecords,
} from "../src/domain/content/post.js";
import { toEncryptedRow, fromEncryptedRow } from "../src/core/store/encrypted-table.js";
import { buildPostMarkerEvent, foldPostMarker } from "../src/domain/content/post-marker.js";
import { CHANNEL_KEYS_PLAINTEXT_FIELDS, CHANNEL_KEY_META_PLAINTEXT_FIELDS } from "../src/core/store/table-fields.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const BOB_PRIV = new Uint8Array(32).fill(2);
const MALLORY_PRIV = new Uint8Array(32).fill(3);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB_PUB = bytesToHex(getPublicKey(BOB_PRIV));
const MALLORY_PUB = bytesToHex(getPublicKey(MALLORY_PRIV));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await db.table("channels").clear();
	await db.table("channelKeys").clear();
	await db.table("channelKeyMeta").clear();
	await db.table("commentAllowlists").clear();
	await db.table("groups").clear();
	await db.table("groupMembers").clear();
	await db.table("posts").clear();
	await db.table("postTombstones").clear();
	await db.table("postMarkers").clear();
});

after(() => {
	db.close();
});

function capturingPublish(bucket) {
	return async (event) => {
		bucket.push(event);
		return { ok: true };
	};
}

async function setupChannelWithBobViewing() {
	await db.table("groups").add({ owner: ALICE_PUB, id: "friends", name: "Друзья" });
	await db.table("groupMembers").add({ groupId: "friends", pubkey: BOB_PUB });
	const published = [];
	const { channelId } = await createChannel(ALICE_PUB, ALICE_PRIV, DB_KEY, { name: "К", description: "d", rules: "" }, ["friends"], capturingPublish(published));
	const grantEvent = published.find((e) => e.kind === 30053);
	await receiveChannelKeyGrant(BOB_PUB, BOB_PRIV, DB_KEY, ALICE_PUB, grantEvent);
	return { channelId };
}

// AC-16 (найдено пользователем прямым осмотром IndexedDB, этап 39/40) — сырой дамп
// таблицы posts не должен выдавать текст поста в открытом виде.
test("AC-16: posts хранится зашифрованным — сырой дамп не содержит text/attachments", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "секретный черновик", attachments: [] });
	const raw = await db.table("posts").get([ALICE_PUB, postId]);
	assert.equal(raw.id, postId);
	assert.equal("text" in raw, false);
	assert.equal("attachments" in raw, false);
	assert.ok(raw.nonce instanceof Uint8Array);
	assert.ok(raw.ciphertext instanceof Uint8Array);

	const decrypted = fromEncryptedRow(raw, DB_KEY);
	assert.equal(decrypted.text, "секретный черновик");
});

test("createDraftPost: локальная запись, НИЧЕГО не публикуется", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "черновик", attachments: [] });
	const row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.status, "draft");
	assert.equal(row.text, "черновик");
});

test("updateDraftPost: редактирует черновик до публикации", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "v1", attachments: [] });
	await updateDraftPost(ALICE_PUB, DB_KEY, postId, { text: "v2", attachments: [] });
	const row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.text, "v2");
});

test("publishPost: публикует kind 30061, Боб (VIEW-держатель) расшифровывает контент", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "первая статья", attachments: [] });
	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));

	const event = published.find((e) => e.kind === 30061);
	assert.ok(event);
	assert.deepEqual(event.tags.find((t) => t[0] === "d"), ["d", `${channelId}:${postId}`]);

	const bobKeyRow = fromEncryptedRow(await db.table("channelKeys").get([BOB_PUB, channelId, 1]), DB_KEY);
	const plaintext = decryptChannelContent(event.content, { 1: bobKeyRow.channelKey });
	const aliceRow = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.deepEqual(JSON.parse(plaintext), { text: "первая статья", attachments: [], status: "published", dueAt: null, done: null, title: null, linkUrl: null, tags: [], publishedAt: aliceRow.createdAt });

	const row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.status, "published");
});

test("publishPost: недопустимый переход (публикация уже опубликованного без unpublish) -> throw", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));
	await assert.rejects(() => publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([])));
});

test("archivePost/unpublishPost: republish того же d-tag с обновлённым статусом", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));

	const archivePublished = [];
	await archivePost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(archivePublished));
	const archiveEvent = archivePublished.find((e) => e.kind === 30061);
	assert.deepEqual(archiveEvent.tags.find((t) => t[0] === "d"), ["d", `${channelId}:${postId}`], "тот же d-tag — replaceable");
	let row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.status, "archived");

	// archived — финальное, ARCHIVE/UNPUBLISH из него недопустимы
	await assert.rejects(() => unpublishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([])));
});

test("unpublishPost: published -> draft, можно отредактировать и опубликовать заново", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "v1", attachments: [] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));
	await unpublishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));

	let row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.status, "draft");

	await updateDraftPost(ALICE_PUB, DB_KEY, postId, { text: "v2 отредактировано", attachments: [] });
	const republished = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(republished));
	const event = republished.find((e) => e.kind === 30061);
	const bobKeyRow = fromEncryptedRow(await db.table("channelKeys").get([BOB_PUB, channelId, 1]), DB_KEY);
	const plaintext = decryptChannelContent(event.content, { 1: bobKeyRow.channelKey });
	assert.equal(JSON.parse(plaintext).text, "v2 отредактировано");
});

test("editPost: опубликованный пост — тот же d-tag, статус published, createdAt прежний, Боб видит новый текст", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "v1", attachments: [], title: "заголовок", tags: ["a"] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));
	const before = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);

	const published = [];
	await editPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, { text: "v2 правка", attachments: [] }, capturingPublish(published));
	const event = published.find((e) => e.kind === 30061);
	assert.ok(event);
	assert.deepEqual(event.tags.find((t) => t[0] === "d"), ["d", `${channelId}:${postId}`]);

	const aliceRow = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(aliceRow.text, "v2 правка");
	assert.equal(aliceRow.status, "published");
	assert.equal(aliceRow.createdAt, before.createdAt);
	assert.equal(aliceRow.title, "заголовок");
	assert.deepEqual(aliceRow.tags, ["a"]);

	const applied = await receivePost(BOB_PUB, DB_KEY, event);
	assert.equal(applied, true);
	const bobRow = fromEncryptedRow(await db.table("posts").get([BOB_PUB, postId]), DB_KEY);
	assert.equal(bobRow.text, "v2 правка");
	assert.equal(bobRow.status, "published");
	assert.equal(bobRow.title, "заголовок");
});

test("editPost: title в патче обновляется, без title — прежний", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "t", attachments: [], title: "старый" });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));
	await editPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, { text: "t2", attachments: [] }, capturingPublish([]));
	assert.equal(fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY).title, "старый");
	await editPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, { text: "t3", attachments: [], title: "новый" }, capturingPublish([]));
	assert.equal(fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY).title, "новый");
});

test("editPost: черновик — локально, без publish", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "v1", attachments: [] });
	const published = [];
	await editPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, { text: "v2", attachments: [] }, capturingPublish(published));
	assert.equal(published.length, 0);
	assert.equal(fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY).text, "v2");
	assert.equal(fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY).status, "draft");
});

test("АДВЕРСАРНО: editPost удалённого поста -> DomainError", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [] });
	await deletePost(ALICE_PUB, ALICE_PRIV, postId, capturingPublish([]));
	await assert.rejects(
		() => editPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, { text: "y", attachments: [] }, capturingPublish([])),
		(err) => err.name === "DomainError",
	);
});

test("АДВЕРСАРНО: подписчик не может editPost чужой записи (authorPubkey !== owner)", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "v1", attachments: [] });
	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	await receivePost(BOB_PUB, DB_KEY, published.find((e) => e.kind === 30061));
	await assert.rejects(
		() => editPost(BOB_PUB, BOB_PRIV, DB_KEY, postId, { text: "взлом", attachments: [] }, capturingPublish([])),
		(err) => err.name === "DomainError",
	);
	assert.equal(fromEncryptedRow(await db.table("posts").get([BOB_PUB, postId]), DB_KEY).text, "v1");
});

test("editPost: старое событие после правки не откатывает текст у читателя", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "v1", attachments: [] });
	const first = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(first));
	const firstEvent = first.find((e) => e.kind === 30061);
	await receivePost(BOB_PUB, DB_KEY, firstEvent);
	// created_at — целые секунды (Math.floor(Date.now()/1000)); без сдвига
	// firstEvent и edited почти всегда попадают в одну и ту же секунду, и
	// LWW-тайбрейк (isNewerVersion) решает по event.id — тест на монетке.
	await new Promise((resolve) => setTimeout(resolve, 1100));
	const edited = [];
	await editPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, { text: "v2", attachments: [] }, capturingPublish(edited));
	await receivePost(BOB_PUB, DB_KEY, edited.find((e) => e.kind === 30061));
	assert.equal(await receivePost(BOB_PUB, DB_KEY, firstEvent), false);
	assert.equal(fromEncryptedRow(await db.table("posts").get([BOB_PUB, postId]), DB_KEY).text, "v2");
});

test("deletePost: черновик (никогда не публиковался) — только локально, БЕЗ kind 5", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [] });
	const published = [];
	await deletePost(ALICE_PUB, ALICE_PRIV, postId, capturingPublish(published));
	assert.equal(published.length, 0, "черновик нечего отзывать на relay");
	const row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.deleted, true);
});

test("deletePost: опубликованный пост -> kind 5 (NIP-09 addressable, F-CH-10)", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));
	const published = [];
	await deletePost(ALICE_PUB, ALICE_PRIV, postId, capturingPublish(published));
	const delEvent = published.find((e) => e.kind === 5);
	assert.ok(delEvent);
	assert.deepEqual(delEvent.tags.find((t) => t[0] === "a"), ["a", `30061:${ALICE_PUB}:${channelId}:${postId}`]);
	const topic = (await db.table("channels").get([ALICE_PUB, channelId])).channelTopic;
	assert.deepEqual(delEvent.tags.find((t) => t[0] === "h"), ["h", topic]);
});

test("N12: receivePostDeletion применяет удаление автора и отклоняет чужое", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "живой пост", attachments: [] });
	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	await receivePost(BOB_PUB, DB_KEY, published.find((e) => e.kind === 30061));
	assert.equal((await listChannelPosts(BOB_PUB, DB_KEY, channelId)).length, 1);

	const deleted = [];
	await deletePost(ALICE_PUB, ALICE_PRIV, postId, capturingPublish(deleted));
	const delEvent = deleted.find((e) => e.kind === 5);
	const applied = await receivePostDeletion(BOB_PUB, DB_KEY, delEvent);
	assert.equal(applied.applied, true);
	assert.equal((await listChannelPosts(BOB_PUB, DB_KEY, channelId)).length, 0);

	const { postId: otherId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "второй", attachments: [] });
	const second = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, otherId, capturingPublish(second));
	await receivePost(BOB_PUB, DB_KEY, second.find((e) => e.kind === 30061));
	const forged = {
		...delEvent,
		pubkey: MALLORY_PUB,
		tags: [["a", `30061:${ALICE_PUB}:${channelId}:${otherId}`], delEvent.tags.find((t) => t[0] === "h")],
	};
	const rejected = await receivePostDeletion(BOB_PUB, DB_KEY, forged);
	assert.equal(rejected.applied, false);
	assert.equal((await listChannelPosts(BOB_PUB, DB_KEY, channelId)).length, 1);
});

test("NAY-87: kind 5 раньше строки поста не даёт ему появиться, повтор 30061 не воскрешает", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "уже удалён", attachments: [] });
	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	const postEvent = published.find((e) => e.kind === 30061);
	const deleted = [];
	await deletePost(ALICE_PUB, ALICE_PRIV, postId, capturingPublish(deleted));
	const delEvent = deleted.find((e) => e.kind === 5);

	const buffered = await receivePostDeletion(BOB_PUB, DB_KEY, delEvent);
	assert.equal(buffered.buffered, true);
	assert.equal(await receivePost(BOB_PUB, DB_KEY, postEvent), true);
	assert.equal((await listChannelPosts(BOB_PUB, DB_KEY, channelId)).length, 0);
	assert.equal(await receivePost(BOB_PUB, DB_KEY, postEvent), true);
	assert.equal((await listChannelPosts(BOB_PUB, DB_KEY, channelId)).length, 0);

	const forged = { ...delEvent, pubkey: MALLORY_PUB, tags: [["a", `30061:${ALICE_PUB}:${channelId}:чужой`]] };
	assert.equal((await receivePostDeletion(BOB_PUB, DB_KEY, forged)).applied, false);
});

test("NAY-87: срок опубликованного поста уходит новым 30061 и не откатывается старым событием", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "срок", attachments: [] });
	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	const first = published.find((e) => e.kind === 30061);
	await receivePost(BOB_PUB, DB_KEY, first);
	const synced = [];
	await setPostDue(ALICE_PUB, postId, 1700000000, { privKey: ALICE_PRIV, dbKey: DB_KEY, publish: capturingPublish(synced) });
	const next = synced.find((e) => e.kind === 30061);
	assert.ok(next);
	assert.ok(next.created_at > first.created_at);
	assert.equal(await receivePost(BOB_PUB, DB_KEY, next), true);
	assert.equal((await listChannelPosts(BOB_PUB, DB_KEY, channelId))[0].dueAt, 1700000000);
	assert.equal(await receivePost(BOB_PUB, DB_KEY, first), false);
	assert.equal((await listChannelPosts(BOB_PUB, DB_KEY, channelId))[0].dueAt, 1700000000);
});

test("NAY-89: отвергнутый срок остаётся местным и не уезжает со следующим успешным «сделано»", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "срок", attachments: [] });
	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	await receivePost(BOB_PUB, DB_KEY, published.find((e) => e.kind === 30061));
	const dueAt = 1_800_000_000;
	const synced = [];
	await setPostDue(ALICE_PUB, postId, dueAt, { privKey: ALICE_PRIV, dbKey: DB_KEY, publish: capturingPublish(synced) });
	await receivePost(BOB_PUB, DB_KEY, synced.find((e) => e.kind === 30061));
	await assert.rejects(
		() => setPostDue(ALICE_PUB, postId, dueAt + 80, { privKey: ALICE_PRIV, dbKey: DB_KEY, publish: async () => ({ ok: false, reason: "rejected" }) }),
		/rejected/,
	);
	assert.equal((await db.table("posts").get([ALICE_PUB, postId])).dueAt, dueAt + 80);
	const doneEvents = [];
	await setPostDone(ALICE_PUB, postId, true, { privKey: ALICE_PRIV, dbKey: DB_KEY, publish: capturingPublish(doneEvents) });
	assert.equal(await receivePost(BOB_PUB, DB_KEY, doneEvents.find((e) => e.kind === 30061)), true);
	const bob = (await listChannelPosts(BOB_PUB, DB_KEY, channelId))[0];
	assert.equal(bob.done, true);
	assert.equal(bob.dueAt, dueAt);
});

test("NAY-87: срок черновика публикует kind 30082 себе и не выкладывает черновик в канал", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "черновик", attachments: [] });
	const published = [];
	await setPostDue(ALICE_PUB, postId, 1700000000, { privKey: ALICE_PRIV, dbKey: DB_KEY, publish: capturingPublish(published) });
	assert.equal(published.some((e) => e.kind === 30061), false);
	assert.equal(published.filter((e) => e.kind === 30082).length, 1);
	const row = await db.table("posts").get([ALICE_PUB, postId]);
	assert.equal(row.status, "draft");
	assert.equal(row.dueAt, 1700000000);
});

test("NAY-87: маркер срока, пришедший раньше строки, накладывается и уступает более новому посту", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "срок", attachments: [] });
	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	const first = published.find((e) => e.kind === 30061);
	const marker = buildPostMarkerEvent(ALICE_PRIV, { postId, dueAt: 42, done: false }, 5000);
	assert.equal(await foldPostMarker(BOB_PUB, DB_KEY, marker, ALICE_PRIV), true);
	assert.equal(await receivePost(BOB_PUB, DB_KEY, { ...first, created_at: 1000, id: "post-before-marker" }), true);
	assert.equal((await listChannelPosts(BOB_PUB, DB_KEY, channelId))[0].dueAt, 42);
	assert.equal(await receivePost(BOB_PUB, DB_KEY, { ...first, created_at: 9000, id: "post-after-marker" }), true);
	assert.equal((await listChannelPosts(BOB_PUB, DB_KEY, channelId))[0].dueAt, null);
});

test("receivePost: Боб получает и расшифровывает пост Алисы, попадает в locally listChannelPosts", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "для всех подписчиков", attachments: [] });
	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	const event = published.find((e) => e.kind === 30061);

	const applied = await receivePost(BOB_PUB, DB_KEY, event);
	assert.equal(applied, true);
	const bobPosts = await listChannelPosts(BOB_PUB, DB_KEY, channelId);
	assert.equal(bobPosts.length, 1);
	assert.equal(bobPosts[0].text, "для всех подписчиков");
});

// Этап 74 — Часть C, C-2 (CONTRACTS.md/DESIGN.md "Этап 74"): receivePost применял
// ЛЮБОЕ входящее 30061 безусловно — archivePost/unpublishPost republish-ят ТОТ ЖЕ
// d-tag с новым status; старая версия ("published"), доставленная ПОСЛЕ архивации,
// откатывала бы пост обратно к видимому статусу вопреки явному действию владельца.
test("АДВЕРСАРНО (C-2): старая версия поста (status='published'), доставленная ПОСЛЕ archivePost, не откатывает статус у подписчика", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "текст", attachments: [] });

	const publishedEvents = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(publishedEvents));
	const publishedEvent = { ...publishedEvents.find((e) => e.kind === 30061), created_at: 1000, id: "post-published" };

	const archivedEvents = [];
	await archivePost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(archivedEvents));
	const archivedEvent = { ...archivedEvents.find((e) => e.kind === 30061), created_at: 2000, id: "post-archived" };

	// Боб получает архивацию первой, затем УСТАРЕВШУЮ "опубликован" (переупорядоченная доставка).
	await receivePost(BOB_PUB, DB_KEY, archivedEvent);
	await receivePost(BOB_PUB, DB_KEY, publishedEvent);

	const row = fromEncryptedRow(await db.table("posts").get([BOB_PUB, postId]), DB_KEY);
	assert.equal(row.status, "archived", "устаревшая версия не должна откатить архивацию");
});

test("АДВЕРСАРНЫЙ (DESIGN.md формализация 2): Mallory (VIEW-держатель, НЕ владелец) подделывает пост тем же channelKey — Боб отбрасывает", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	// Дадим Mallory тоже VIEW (она честный подписчик, просто пытается выдать себя за владельца)
	await db.table("groupMembers").add({ groupId: "friends", pubkey: MALLORY_PUB });
	// (группа уже создана в setupChannelWithBobViewing с одним Бобом — добавим Mallory вручную
	// через тот же kind 30053 механизм, реиспользуя приватный доступ к ключу канала Алисы)
	const aliceKeyRow = fromEncryptedRow(await db.table("channelKeys").get([ALICE_PUB, channelId, 1]), DB_KEY);
	const aliceChannelRow = await db.table("channels").get([ALICE_PUB, channelId]);
	const { sendViewGrant } = await import("../src/domain/content/channel-access.js");
	const grantPublish = [];
	await sendViewGrant(
		ALICE_PUB,
		ALICE_PRIV,
		{ channelId, channelTopic: aliceChannelRow.channelTopic, channelKey: aliceKeyRow.channelKey },
		MALLORY_PUB,
		1,
		capturingPublish(grantPublish),
	);
	const { decryptChannelKeyGrant } = await import("../src/core/crypto/channel-key.js");
	const grant = decryptChannelKeyGrant(grantPublish[0].content, MALLORY_PRIV, ALICE_PUB);
	await db.table("channelKeys").put(toEncryptedRow({ ownerPubkey: MALLORY_PUB, channelId, keyVersion: 1, channelKey: grant.channelKey }, CHANNEL_KEYS_PLAINTEXT_FIELDS, DB_KEY));

	// Mallory теперь ИМЕЕТ channelKey (законно, как читатель) — но НЕ владелец канала.
	// Она шифрует "пост" тем же ключом и публикует его с тем же #h — расшифровывается
	// прекрасно, но она не создатель канала.
	const { encryptChannelContent } = await import("../src/core/crypto/channel-key.js");
	const { sign } = await import("../src/core/crypto/sign.js");
	const forgedContent = encryptChannelContent(
		JSON.stringify({ text: "поддельная статья от имени Алисы", attachments: [], status: "published" }),
		grant.channelKey,
		1,
	);
	const forgedEvent = sign(
		{
			kind: 30061,
			content: forgedContent,
			tags: [
				["d", `${channelId}:forged-post-id`],
				["h", aliceChannelRow.channelTopic],
			],
			created_at: Math.floor(Date.now() / 1000),
		},
		MALLORY_PRIV,
	);

	const applied = await receivePost(BOB_PUB, DB_KEY, forgedEvent);
	assert.equal(applied, false, "пост НЕ от создателя канала обязан быть отклонён");
	const bobPosts = await listChannelPosts(BOB_PUB, DB_KEY, channelId);
	assert.equal(bobPosts.length, 0);
});

// --- republishAllPostsUnderCurrentKey (этап 74, найдено живой проверкой:
// revokeViewFromMember ротирует channelKey, но посты на relay оставались
// зашифрованы СТАРОЙ версией — повторно добавленный читатель никогда не
// расшифровывал историю). Симулируем ротацию напрямую (без revokeViewFromMember/
// channel-visibility.js — изолированный тест доменной функции).

async function rotateChannelKeyManually(channelId, newVersion) {
	const newKeyHex = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
	await db.table("channelKeys").put(toEncryptedRow({ ownerPubkey: ALICE_PUB, channelId, keyVersion: newVersion, channelKey: newKeyHex }, CHANNEL_KEYS_PLAINTEXT_FIELDS, DB_KEY));
	await db.table("channelKeyMeta").put(toEncryptedRow({ ownerPubkey: ALICE_PUB, channelId, currentVersion: newVersion }, CHANNEL_KEY_META_PLAINTEXT_FIELDS, DB_KEY));
	return newKeyHex;
}

test("republishAllPostsUnderCurrentKey: переиздаёт published-пост под НОВОЙ версией ключа — читатель, получивший её ПОСЛЕ ротации, расшифровывает", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "старый пост", attachments: [] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));

	const newKeyHex = await rotateChannelKeyManually(channelId, 2);

	const published = [];
	await republishAllPostsUnderCurrentKey(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, capturingPublish(published));
	const republishedEvent = published.find((e) => e.kind === 30061);
	assert.ok(republishedEvent, "обязан переиздать пост");
	assert.deepEqual(republishedEvent.tags.find((t) => t[0] === "d"), ["d", `${channelId}:${postId}`], "тот же d-tag — replaceable замена на relay");

	const plaintext = decryptChannelContent(republishedEvent.content, { 2: newKeyHex });
	const aliceRow = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.deepEqual(JSON.parse(plaintext), { text: "старый пост", attachments: [], status: "published", dueAt: null, done: null, title: null, linkUrl: null, tags: [], publishedAt: aliceRow.createdAt });

	// Читатель, получивший грант именно ЭТОЙ (новой) версии, расшифровывает.
	const aliceChannelRow = fromEncryptedRow(await db.table("channels").get([ALICE_PUB, channelId]), DB_KEY);
	const newGrantContent = encryptChannelKeyGrant(channelId, aliceChannelRow.channelTopic, newKeyHex, 2, ALICE_PRIV, BOB_PUB);
	await receiveChannelKeyGrant(BOB_PUB, BOB_PRIV, DB_KEY, ALICE_PUB, { content: newGrantContent });
	await receivePost(BOB_PUB, DB_KEY, republishedEvent);
	const bobPosts = await listChannelPosts(BOB_PUB, DB_KEY, channelId);
	assert.equal(bobPosts.find((p) => p.id === postId)?.text, "старый пост");
});

test("republishAllPostsUnderCurrentKey: НЕ переиздаёт draft (никогда не публиковался — нечего переиздавать)", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "черновик", attachments: [] });
	await rotateChannelKeyManually(channelId, 2);

	const published = [];
	await republishAllPostsUnderCurrentKey(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, capturingPublish(published));
	assert.deepEqual(published, []);
});

test("republishAllPostsUnderCurrentKey: НЕ переиздаёт удалённый пост", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "будет удалён", attachments: [] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));
	await deletePost(ALICE_PUB, ALICE_PRIV, postId, capturingPublish([]));
	await rotateChannelKeyManually(channelId, 2);

	const published = [];
	await republishAllPostsUnderCurrentKey(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, capturingPublish(published));
	assert.deepEqual(published, []);
});

test("АДВЕРСАРНО: republishAllPostsUnderCurrentKey — публикация ОДНОГО поста падает, остальные всё равно переиздаются (best-effort)", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId: failId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "упадёт", attachments: [] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, failId, capturingPublish([]));
	const { postId: okId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "пройдёт", attachments: [] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, okId, capturingPublish([]));
	await rotateChannelKeyManually(channelId, 2);

	const published = [];
	const flakyPublish = async (event) => {
		const dTag = event.tags.find((t) => t[0] === "d")?.[1];
		if (dTag?.endsWith(failId)) return { ok: false, reason: "симулированный сбой relay" };
		published.push(event);
		return { ok: true };
	};
	await assert.doesNotReject(() => republishAllPostsUnderCurrentKey(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, flakyPublish));
	assert.equal(published.length, 1, "упавший пост пропущен, остальные переизданы");
	assert.deepEqual(published[0].tags.find((t) => t[0] === "d"), ["d", `${channelId}:${okId}`]);
});

// --- Этап 1 (REDESIGN-SPEC.md) — признаки записи: dueAt/done (plaintext) + title/linkUrl (зашифровано)

test("createDraftPost: title/linkUrl принимаются при создании, dueAt/done всегда стартуют null", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, {
		text: "текст",
		attachments: [],
		title: "Заголовок",
		linkUrl: "https://example.com",
	});
	const row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.title, "Заголовок");
	assert.equal(row.linkUrl, "https://example.com");
	assert.equal(row.dueAt, null);
	assert.equal(row.done, null);
});

test("createDraftPost: без title/linkUrl — оба null по умолчанию", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "текст", attachments: [] });
	const row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.title, null);
	assert.equal(row.linkUrl, null);
});

test("AC-16 продолжение: dueAt/done лежат в БД открытым текстом (индексируемые), title/linkUrl — нет", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, {
		text: "x",
		attachments: [],
		title: "секретный заголовок",
		linkUrl: "https://secret.example",
	});
	await setPostDue(ALICE_PUB, postId, 1700000000);
	const raw = await db.table("posts").get([ALICE_PUB, postId]);
	assert.equal(raw.dueAt, 1700000000, "dueAt читается без расшифровки");
	assert.equal("title" in raw, false, "title не лежит plaintext-полем");
	assert.equal("linkUrl" in raw, false, "linkUrl не лежит plaintext-полем");
	assert.equal(JSON.stringify(raw).includes("секретный заголовок"), false, "сырой дамп не содержит title");
});

test("setPostDue/clearPostDue: устанавливает и снимает срок, не трогая done/title/linkUrl", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, {
		text: "x",
		attachments: [],
		title: "T",
		linkUrl: "https://l",
	});
	await makePostTask(ALICE_PUB, postId);

	await setPostDue(ALICE_PUB, postId, 1700000000);
	let row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.dueAt, 1700000000);
	assert.equal(row.done, false, "done не тронут установкой срока");
	assert.equal(row.title, "T");
	assert.equal(row.linkUrl, "https://l");

	await clearPostDue(ALICE_PUB, postId);
	row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.dueAt, null);
	assert.equal(row.done, false, "снятие срока не стирает отметку дела");
	assert.equal(row.title, "T");
	assert.equal(row.linkUrl, "https://l");
});

test("makePostTask/unmakePostTask/setPostDone: три состояния done, срок не трогают", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [] });
	await setPostDue(ALICE_PUB, postId, 1700000000);

	await makePostTask(ALICE_PUB, postId);
	let row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.done, false, "makePostTask ставит done=false, не true");
	assert.equal(row.dueAt, 1700000000);

	await setPostDone(ALICE_PUB, postId, true);
	row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.done, true);
	assert.equal(row.dueAt, 1700000000, "отметка выполнения не стирает срок");

	await unmakePostTask(ALICE_PUB, postId);
	row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.done, null, "unmakePostTask возвращает done в null (не false)");
	assert.equal(row.dueAt, 1700000000, "unmakePostTask срок НЕ трогает (REDESIGN-SPEC.md, этап 1)");
});

test("АДВЕРСАРНО: setPostDue/setPostDone/makePostTask/unmakePostTask на несуществующий пост -> DomainError", async () => {
	await assert.rejects(() => setPostDue(ALICE_PUB, "нет-такого", 1700000000));
	await assert.rejects(() => clearPostDue(ALICE_PUB, "нет-такого"));
	await assert.rejects(() => setPostDone(ALICE_PUB, "нет-такого", true));
	await assert.rejects(() => makePostTask(ALICE_PUB, "нет-такого"));
	await assert.rejects(() => unmakePostTask(ALICE_PUB, "нет-такого"));
});

// Изоляция по владельцу — составной ключ [ownerPubkey, postId], тот же класс
// пробела, что database.js многократно документирует как реальный найденный
// класс бага (мультиаккаунт на одном устройстве видел чужие данные, этапы
// 25/30/31/36/72). postId существует, но принадлежит ДРУГОМУ владельцу —
// строки [BOB_PUB, postId] в базе нет вообще, обязана бросить, а не молча
// создать чужую запись под чужим postId.
test("АДВЕРСАРНО: чужой postId под своим ownerPubkey -> DomainError, не создаёт и не трогает чужую запись", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "алисин пост", attachments: [] });

	await assert.rejects(() => setPostDue(BOB_PUB, postId, 1700000000), /пост не найден/);
	await assert.rejects(() => makePostTask(BOB_PUB, postId), /пост не найден/);

	const bobRow = await db.table("posts").get([BOB_PUB, postId]);
	assert.equal(bobRow, undefined, "чужая запись под тем же postId не создана");
	const aliceRow = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(aliceRow.dueAt, null, "запись владельца не задета попыткой чужого ownerPubkey");
	assert.equal(aliceRow.done, null);
});

test("setPostDue/setPostDone — локальные, ничего не публикуют", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [] });
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));

	const published = [];
	await setPostDue(ALICE_PUB, postId, 1700000000);
	await makePostTask(ALICE_PUB, postId);
	assert.deepEqual(published, [], "setPostDue/makePostTask не публикуют события");
});

test("updateDraftPost: правка text/attachments не стирает title/linkUrl/dueAt/done", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, {
		text: "v1",
		attachments: [],
		title: "T",
		linkUrl: "https://l",
	});
	await setPostDue(ALICE_PUB, postId, 1700000000);
	await makePostTask(ALICE_PUB, postId);

	await updateDraftPost(ALICE_PUB, DB_KEY, postId, { text: "v2", attachments: [] });
	const row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.equal(row.text, "v2");
	assert.equal(row.title, "T");
	assert.equal(row.linkUrl, "https://l");
	assert.equal(row.dueAt, 1700000000);
	assert.equal(row.done, false);
});

test("publishPost: relay-payload несёт dueAt/done/title/linkUrl вместе с text/attachments/status", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, {
		text: "текст",
		attachments: [],
		title: "Заголовок",
		linkUrl: "https://example.com",
	});
	await setPostDue(ALICE_PUB, postId, 1700000000);
	await makePostTask(ALICE_PUB, postId);

	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	const event = published.find((e) => e.kind === 30061);
	const bobKeyRow = fromEncryptedRow(await db.table("channelKeys").get([BOB_PUB, channelId, 1]), DB_KEY);
	const plaintext = decryptChannelContent(event.content, { 1: bobKeyRow.channelKey });
	const aliceRow = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.deepEqual(JSON.parse(plaintext), {
		text: "текст",
		attachments: [],
		status: "published",
		dueAt: 1700000000,
		done: false,
		title: "Заголовок",
		linkUrl: "https://example.com",
		tags: [],
		publishedAt: aliceRow.createdAt,
	});
});

test("receivePost: старое событие БЕЗ новых полей -> подставляются null, приём не падает", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const aliceChannelRow = await db.table("channels").get([ALICE_PUB, channelId]);
	const aliceKeyRow = fromEncryptedRow(await db.table("channelKeys").get([ALICE_PUB, channelId, 1]), DB_KEY);
	const { sign } = await import("../src/core/crypto/sign.js");
	const { encryptChannelContent } = await import("../src/core/crypto/channel-key.js");

	// Событие в СТАРОМ формате (до этапа 1) — payload без dueAt/done/title/linkUrl.
	const oldFormatContent = encryptChannelContent(
		JSON.stringify({ text: "старый пост", attachments: [], status: "published" }),
		aliceKeyRow.channelKey,
		1,
	);
	const oldEvent = sign(
		{
			kind: 30061,
			content: oldFormatContent,
			tags: [
				["d", `${channelId}:old-format-post`],
				["h", aliceChannelRow.channelTopic],
			],
			created_at: Math.floor(Date.now() / 1000),
		},
		ALICE_PRIV,
	);

	const applied = await receivePost(BOB_PUB, DB_KEY, oldEvent);
	assert.equal(applied, true);
	const row = fromEncryptedRow(await db.table("posts").get([BOB_PUB, "old-format-post"]), DB_KEY);
	assert.equal(row.text, "старый пост");
	assert.equal(row.dueAt, null);
	assert.equal(row.done, null);
	assert.equal(row.title, null);
	assert.equal(row.linkUrl, null);
});

test("receivePost: новое событие с полными признаками -> все четыре поля применяются у читателя", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, {
		text: "с признаками",
		attachments: [],
		title: "Заголовок",
		linkUrl: "https://example.com",
	});
	await setPostDue(ALICE_PUB, postId, 1700000000);
	await makePostTask(ALICE_PUB, postId);

	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	const event = published.find((e) => e.kind === 30061);

	await receivePost(BOB_PUB, DB_KEY, event);
	const row = fromEncryptedRow(await db.table("posts").get([BOB_PUB, postId]), DB_KEY);
	assert.equal(row.dueAt, 1700000000);
	assert.equal(row.done, false);
	assert.equal(row.title, "Заголовок");
	assert.equal(row.linkUrl, "https://example.com");
});

test("republishAllPostsUnderCurrentKey: переносит текущие локальные dueAt/done/title/linkUrl в переизданный payload", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, {
		text: "старый пост",
		attachments: [],
		title: "Заголовок",
		linkUrl: "https://example.com",
	});
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish([]));
	await setPostDue(ALICE_PUB, postId, 1700000000);
	await makePostTask(ALICE_PUB, postId);

	const newKeyHex = await rotateChannelKeyManually(channelId, 2);
	const published = [];
	await republishAllPostsUnderCurrentKey(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, capturingPublish(published));
	const event = published.find((e) => e.kind === 30061);
	const plaintext = decryptChannelContent(event.content, { 2: newKeyHex });
	const parsed = JSON.parse(plaintext);
	assert.equal(parsed.dueAt, 1700000000);
	assert.equal(parsed.done, false);
	assert.equal(parsed.title, "Заголовок");
	assert.equal(parsed.linkUrl, "https://example.com");
});

// --- Этап 1-довесок (CONTRACTS.md) — tags: string[], зашифровано, дефолт []

test("createDraftPost: tags принимаются при создании, по умолчанию []", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId: withTags } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [], tags: ["mls", "разобраться"] });
	const row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, withTags]), DB_KEY);
	assert.deepEqual(row.tags, ["mls", "разобраться"]);

	const { postId: noTags } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "y", attachments: [] });
	const row2 = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, noTags]), DB_KEY);
	assert.deepEqual(row2.tags, []);
});

test("AC-16 продолжение: tags лежит зашифрованным — сырой дамп не содержит значений тегов", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [], tags: ["секретный-тег"] });
	const raw = await db.table("posts").get([ALICE_PUB, postId]);
	assert.equal("tags" in raw, false);
	assert.equal(JSON.stringify(raw).includes("секретный-тег"), false);
});

test("setPostTags: работает при любом статусе, не публикует, не трогает остальные признаки", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [] });
	await setPostDue(ALICE_PUB, postId, 1700000000);

	const published = [];
	await setPostTags(ALICE_PUB, DB_KEY, postId, ["грант"]);
	assert.deepEqual(published, [], "setPostTags не публикует на черновике");
	let row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.deepEqual(row.tags, ["грант"]);
	assert.equal(row.dueAt, 1700000000, "теги не стирают срок");

	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	const afterPublish = published.length;
	await setPostTags(ALICE_PUB, DB_KEY, postId, ["грант", "второй"]);
	assert.equal(published.length, afterPublish, "setPostTags после публикации тоже локальна");
	row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.deepEqual(row.tags, ["грант", "второй"]);
});

test("АДВЕРСАРНО: setPostTags на несуществующий пост -> DomainError", async () => {
	await assert.rejects(() => setPostTags(ALICE_PUB, DB_KEY, "нет-такого", ["x"]));
});

test("updateDraftPost: правка text/attachments не стирает tags", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "v1", attachments: [], tags: ["a", "b"] });
	await updateDraftPost(ALICE_PUB, DB_KEY, postId, { text: "v2", attachments: [] });
	const row = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, postId]), DB_KEY);
	assert.deepEqual(row.tags, ["a", "b"]);
});

test("publishPost/receivePost: tags едет в relay-payload, старые события без tags -> []", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "x", attachments: [], tags: ["mls"] });
	const published = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
	const event = published.find((e) => e.kind === 30061);
	const bobKeyRow = fromEncryptedRow(await db.table("channelKeys").get([BOB_PUB, channelId, 1]), DB_KEY);
	assert.deepEqual(JSON.parse(decryptChannelContent(event.content, { 1: bobKeyRow.channelKey })).tags, ["mls"]);

	await receivePost(BOB_PUB, DB_KEY, event);
	const bobRow = fromEncryptedRow(await db.table("posts").get([BOB_PUB, postId]), DB_KEY);
	assert.deepEqual(bobRow.tags, ["mls"]);

	// Старое событие (до довеска) без поля tags вовсе.
	const { encryptChannelContent } = await import("../src/core/crypto/channel-key.js");
	const { sign } = await import("../src/core/crypto/sign.js");
	const aliceChannelRow = await db.table("channels").get([ALICE_PUB, channelId]);
	const aliceKeyRow = fromEncryptedRow(await db.table("channelKeys").get([ALICE_PUB, channelId, 1]), DB_KEY);
	const oldEvent = sign(
		{
			kind: 30061,
			content: encryptChannelContent(JSON.stringify({ text: "старый", attachments: [], status: "published" }), aliceKeyRow.channelKey, 1),
			tags: [["d", `${channelId}:old-no-tags`], ["h", aliceChannelRow.channelTopic]],
			created_at: Math.floor(Date.now() / 1000),
		},
		ALICE_PRIV,
	);
	await receivePost(BOB_PUB, DB_KEY, oldEvent);
	const oldRow = fromEncryptedRow(await db.table("posts").get([BOB_PUB, "old-no-tags"]), DB_KEY);
	assert.deepEqual(oldRow.tags, []);
});

// Редизайн интерфейса, этап 4 (CONTRACTS.md) — listDueRecords, выборка через
// индекс [ownerPubkey+dueAt] (этап 1), без полного перебора.

test("listDueRecords: пустой аккаунт (ни одной записи со сроком) -> []", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "без срока", attachments: [] });
	assert.deepEqual(await listDueRecords(ALICE_PUB, DB_KEY), []);
});

test("listDueRecords: сортировка по возрастанию dueAt", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const late = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "поздний", attachments: [] });
	const early = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "ранний", attachments: [] });
	const mid = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "средний", attachments: [] });
	await setPostDue(ALICE_PUB, late.postId, 3000);
	await setPostDue(ALICE_PUB, early.postId, 1000);
	await setPostDue(ALICE_PUB, mid.postId, 2000);
	const result = await listDueRecords(ALICE_PUB, DB_KEY);
	assert.deepEqual(result.map((r) => r.text), ["ранний", "средний", "поздний"]);
});

test("listDueRecords: done === true исключается, done === null («ссылка со сроком») остаётся", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const doneTask = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "сделано", attachments: [] });
	await setPostDue(ALICE_PUB, doneTask.postId, 1000);
	await makePostTask(ALICE_PUB, doneTask.postId);
	await setPostDone(ALICE_PUB, doneTask.postId, true);

	const openTask = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "не сделано", attachments: [] });
	await setPostDue(ALICE_PUB, openTask.postId, 2000);
	await makePostTask(ALICE_PUB, openTask.postId);

	const linkWithDue = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "ссылка со сроком", attachments: [], linkUrl: "https://x.example" });
	await setPostDue(ALICE_PUB, linkWithDue.postId, 3000);

	const result = await listDueRecords(ALICE_PUB, DB_KEY);
	assert.deepEqual(result.map((r) => r.text), ["не сделано", "ссылка со сроком"]);
});

test("listDueRecords: удалённая запись исключается", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "будет удалена", attachments: [] });
	await setPostDue(ALICE_PUB, postId, 1000);
	await deletePost(ALICE_PUB, ALICE_PRIV, postId, capturingPublish([]));
	assert.deepEqual(await listDueRecords(ALICE_PUB, DB_KEY), []);
});

test("listDueRecords: чужой ownerPubkey не подмешивается (межвладельческая изоляция)", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const { postId } = await createDraftPost(BOB_PUB, DB_KEY, channelId, { text: "боб", attachments: [] });
	await setPostDue(BOB_PUB, postId, 1000);
	assert.deepEqual(await listDueRecords(ALICE_PUB, DB_KEY), []);
	assert.equal((await listDueRecords(BOB_PUB, DB_KEY)).length, 1);
});

test("listDueRecords: until ограничивает верхнюю границу диапазона", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const soon = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "скоро", attachments: [] });
	const later = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "потом", attachments: [] });
	await setPostDue(ALICE_PUB, soon.postId, 1000);
	await setPostDue(ALICE_PUB, later.postId, 5000);

	const bounded = await listDueRecords(ALICE_PUB, DB_KEY, { until: 2000 });
	assert.deepEqual(bounded.map((r) => r.text), ["скоро"]);

	const unbounded = await listDueRecords(ALICE_PUB, DB_KEY);
	assert.deepEqual(unbounded.map((r) => r.text), ["скоро", "потом"]);
});

// Размер поста против предела relay (strfry maxEventSize = 262144 с 2026-10-22). Решение владельца 2026-10-22:
// видимый предел 40 000 знаков; проверяем, что реально уходит, а что нет.
import { estimatePostEventBytes, relayMessageBytes, POST_MAX_EVENT_BYTES, RELAY_MAX_EVENT_BYTES } from "../src/domain/content/post-size.js";

const ATTACHMENT = { type: "image", manifestDigest: "a".repeat(64), fileKey: "k".repeat(44), mime: "image/jpeg", size: 123456, name: "фото с длинным именем.jpg", server: "https://files.example.org", previewDigest: "b".repeat(64), previewKey: "p".repeat(44), position: "below", layout: "grid" };

function markedLatin(n) {
	// 40 000 видимых латинских знаков с разметкой: жирный, курсив, ссылки, заголовки
	let s = "";
	let i = 0;
	while (s.length < n) s += i++ % 7 === 0 ? `\n\n## Heading ${i}\n\n` : `Some **bold** and *italic* words with a [link](https://example.com/${i}). `;
	return s;
}

test("размер: оценка формы не меньше настоящего события и близка к нему (до 3 %)", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	for (const [text, attachments] of [["коротко", []], ["я".repeat(15000), [ATTACHMENT]], [markedLatin(30000), [ATTACHMENT, ATTACHMENT]]]) {
		const { postId } = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text, attachments, title: "Тема" });
		const published = [];
		await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, postId, capturingPublish(published));
		const actual = relayMessageBytes(published.find((e) => e.kind === 30061));
		const known = estimatePostEventBytes({ text, title: "Тема", attachments });
		const unknown = estimatePostEventBytes({ text, title: "Тема", extraAttachments: attachments.length });
		assert.ok(known >= actual && unknown >= actual, `оценка ${known}/${unknown} < факта ${actual}`);
		assert.ok(known - actual <= Math.max(1200, actual * 0.03), `оценка ${known} слишком далеко от факта ${actual}`);
	}
});

test("размер: предел relay — 256 КБ, клиент держит запас и проверяет по нему", () => {
	assert.equal(RELAY_MAX_EVENT_BYTES, 262144);
	assert.ok(POST_MAX_EVENT_BYTES < RELAY_MAX_EVENT_BYTES && POST_MAX_EVENT_BYTES >= RELAY_MAX_EVENT_BYTES - 32768);
});

test("размер: 40 000 знаков латиницей с разметкой, кириллицей и иероглифами проходят relay; больше предела — нет, и наружу ничего не уходит", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const published = [];
	let ok = null;
	for (const text of [markedLatin(40000), "ж".repeat(40000), "字".repeat(40000)]) {
		ok = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text, attachments: [ATTACHMENT] });
		await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, ok.postId, capturingPublish(published));
		const event = published.at(-1);
		assert.ok(relayMessageBytes(event) <= POST_MAX_EVENT_BYTES, `${relayMessageBytes(event)} > ${POST_MAX_EVENT_BYTES}`);
	}

	const huge = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "ж".repeat(130000), attachments: [] });
	const none = [];
	await assert.rejects(publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, huge.postId, capturingPublish(none)), (err) => err.key === "errors.postTooLarge" && err.params.maxKb === POST_MAX_EVENT_BYTES / 1024);
	assert.equal(none.length, 0);
	await assert.rejects(editPost(ALICE_PUB, ALICE_PRIV, DB_KEY, ok.postId, { text: "ж".repeat(130000), attachments: [] }, capturingPublish(none)), (err) => err.key === "errors.postTooLarge");
	assert.equal(none.length, 0);
});

async function waitPastSecond(prevUnix) {
	const deadline = Date.now() + 2500;
	while (Math.floor(Date.now() / 1000) <= prevUnix) {
		if (Date.now() > deadline) break;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

// NAY-91. У автора место поста — createdAt черновика, правка его не двигает.
// Реле хранит только последнюю замену 30061. Читатель, у которого исходной
// версии не было, не должен брать место из created_at правки.
test("NAY-91: правка не поднимает пост у читателя без исходной версии", async () => {
	const { channelId } = await setupChannelWithBobViewing();
	const early = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "early", attachments: [] });
	const earlyRow = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, early.postId]), DB_KEY);
	const earlyPublished = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, early.postId, capturingPublish(earlyPublished));
	await waitPastSecond(earlyRow.createdAt);
	const late = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "late post", attachments: [] });
	const lateRow = fromEncryptedRow(await db.table("posts").get([ALICE_PUB, late.postId]), DB_KEY);
	const latePublished = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, late.postId, capturingPublish(latePublished));
	await waitPastSecond(lateRow.createdAt);
	const edited = [];
	await editPost(ALICE_PUB, ALICE_PRIV, DB_KEY, early.postId, { text: "early edited", attachments: [] }, capturingPublish(edited));
	const lateEvent = latePublished.find((e) => e.kind === 30061);
	const earlyEdit = edited.find((e) => e.kind === 30061);
	assert.ok(earlyEdit.created_at > lateEvent.created_at, "правка позже позднего поста — иначе тест не ловит сдвиг");

	await receivePost(BOB_PUB, DB_KEY, lateEvent);
	await receivePost(BOB_PUB, DB_KEY, earlyEdit);
	const bobEarly = fromEncryptedRow(await db.table("posts").get([BOB_PUB, early.postId]), DB_KEY);
	const bobLate = fromEncryptedRow(await db.table("posts").get([BOB_PUB, late.postId]), DB_KEY);
	assert.equal(bobEarly.text, "early edited");
	assert.equal(bobEarly.createdAt, earlyRow.createdAt);
	assert.ok(bobEarly.createdAt < bobLate.createdAt, "ранний пост остаётся ниже позднего");

	const bobHadOriginal = await createDraftPost(ALICE_PUB, DB_KEY, channelId, { text: "seen", attachments: [] });
	const seenPublished = [];
	await publishPost(ALICE_PUB, ALICE_PRIV, DB_KEY, bobHadOriginal.postId, capturingPublish(seenPublished));
	const seenOriginal = seenPublished.find((e) => e.kind === 30061);
	await receivePost(BOB_PUB, DB_KEY, seenOriginal);
	const before = fromEncryptedRow(await db.table("posts").get([BOB_PUB, bobHadOriginal.postId]), DB_KEY).createdAt;
	await waitPastSecond(seenOriginal.created_at);
	const seenEdited = [];
	await editPost(ALICE_PUB, ALICE_PRIV, DB_KEY, bobHadOriginal.postId, { text: "seen edited", attachments: [] }, capturingPublish(seenEdited));
	await receivePost(BOB_PUB, DB_KEY, seenEdited.find((e) => e.kind === 30061));
	const after = fromEncryptedRow(await db.table("posts").get([BOB_PUB, bobHadOriginal.postId]), DB_KEY);
	assert.equal(after.text, "seen edited");
	assert.equal(after.createdAt, before, "у того, кто видел исходную версию, место не двигается");
});
