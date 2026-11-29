import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { appendEvent } from "../src/core/store/event-log.js";
import { getPostDraft, savePostDraft, clearPostDraft, newPostDraftKey, editPostDraftKey, buildPostDraftEvent, foldPostDraft, rebuildPostDrafts } from "../src/domain/content/post-drafts.js";

const ALICE_PRIV = new Uint8Array(32).fill(4);
const ALICE_SYNC = bytesToHex(getPublicKey(ALICE_PRIV));

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const KEY_A = crypto.getRandomValues(new Uint8Array(32));
const KEY_B = crypto.getRandomValues(new Uint8Array(32));

before(async () => {
	await db.open();
});
beforeEach(async () => {
	await db.table("postDrafts").clear();
});
after(() => db.close());

test("черновик поста: сохранить, прочитать, перезаписать, стереть", async () => {
	const k = newPostDraftKey("ch1");
	assert.equal(await getPostDraft(ALICE, KEY_A, k), null);
	await savePostDraft(ALICE, KEY_A, k, { text: "**привет**", title: "Тема" }, 1000);
	assert.deepEqual(await getPostDraft(ALICE, KEY_A, k), { text: "**привет**", title: "Тема", updatedAt: 1000 });
	await savePostDraft(ALICE, KEY_A, k, { text: "ещё", title: "" }, 2000);
	assert.equal((await getPostDraft(ALICE, KEY_A, k)).text, "ещё");
	await clearPostDraft(ALICE, k);
	assert.equal(await getPostDraft(ALICE, KEY_A, k), null);
});

test("новый пост и правка поста — разные черновики; у каждого владельца свои", async () => {
	await savePostDraft(ALICE, KEY_A, newPostDraftKey("x"), { text: "новый", title: "" });
	await savePostDraft(ALICE, KEY_A, editPostDraftKey("x"), { text: "правка", title: "" });
	await savePostDraft(BOB, KEY_B, newPostDraftKey("x"), { text: "у боба", title: "" });
	assert.equal((await getPostDraft(ALICE, KEY_A, newPostDraftKey("x"))).text, "новый");
	assert.equal((await getPostDraft(ALICE, KEY_A, editPostDraftKey("x"))).text, "правка");
	assert.equal((await getPostDraft(BOB, KEY_B, newPostDraftKey("x"))).text, "у боба");
});

test("на диске текст и заголовок только в шифртексте; без dbKey ничего не пишется и не читается", async () => {
	const k = editPostDraftKey("p1");
	await savePostDraft(ALICE, KEY_A, k, { text: "секретный текст", title: "секретная тема" });
	const raw = await db.table("postDrafts").get([ALICE, k]);
	assert.deepEqual(Object.keys(raw).sort(), ["ciphertext", "key", "nonce", "ownerPubkey"]);
	assert.ok(!JSON.stringify(raw).includes("секрет"));
	assert.equal(await getPostDraft(ALICE, null, k), null);
	await savePostDraft(BOB, null, k, { text: "открытым текстом", title: "" });
	assert.equal(await db.table("postDrafts").get([BOB, k]), undefined);
});

test("NAY-87: черновик поста синхронизируется событием, старое не затирает, пустое стирает", async () => {
	const key = newPostDraftKey("ch");
	const published = [];
	await savePostDraft(ALICE_SYNC, KEY_A, key, { text: "раз", title: "т" }, 1000, {
		privKey: ALICE_PRIV,
		publish: async (event) => {
			published.push(event);
			return { ok: true };
		},
	});
	assert.equal((await getPostDraft(ALICE_SYNC, KEY_A, key)).text, "раз");
	assert.equal(published[0].kind, 30081);
	const older = buildPostDraftEvent(ALICE_PRIV, { key, text: "старое", title: "" }, published[0].created_at - 10);
	assert.equal(await foldPostDraft(ALICE_SYNC, KEY_A, older, ALICE_PRIV), false);
	assert.equal((await getPostDraft(ALICE_SYNC, KEY_A, key)).text, "раз");
	const newer = buildPostDraftEvent(ALICE_PRIV, { key, text: "два", title: "н" }, published[0].created_at + 10);
	await db.table("events").clear();
	await appendEvent(newer);
	await db.table("postDrafts").delete([ALICE_SYNC, key]);
	await rebuildPostDrafts(ALICE_SYNC, ALICE_PRIV, KEY_A);
	assert.equal((await getPostDraft(ALICE_SYNC, KEY_A, key)).text, "два");
	const cleared = [];
	await clearPostDraft(ALICE_SYNC, key, {
		privKey: ALICE_PRIV,
		dbKey: KEY_A,
		publish: async (event) => {
			cleared.push(event);
			return { ok: true };
		},
	});
	assert.equal(await getPostDraft(ALICE_SYNC, KEY_A, key), null);
	assert.equal(cleared.length, 1);
});

test("NAY-87: отказ реле не стирает уже записанный черновик", async () => {
	const key = newPostDraftKey("z");
	await assert.rejects(
		() => savePostDraft(ALICE_SYNC, KEY_A, key, { text: "жив", title: "" }, 1, { privKey: ALICE_PRIV, publish: async () => ({ ok: false, reason: "нет" }) }),
		/нет/,
	);
	assert.equal((await getPostDraft(ALICE_SYNC, KEY_A, key)).text, "жив");
});
