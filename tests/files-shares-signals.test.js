import "fake-indexeddb/auto";
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { dbKeySig } from "../src/ui/signals/auth.js";
import { initFiles, createFolder, openFolder } from "../src/ui/signals/files.js";
import { sharedNodeIds, shareGrantees, initShares, shareFolder, revokeAccess, listGrantees, closeAccessForAll, mySharesList } from "../src/ui/signals/shares.js";
import { projected } from "../src/ui/signals/files.js";

const OWNER_PRIV = new Uint8Array(32).fill(30);
const OWNER_PUB = bytesToHex(getPublicKey(OWNER_PRIV));
const ALICE_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(31)));
const BOB_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(32)));

function makeFakeBlossom() {
	const store = new Map();
	async function sha256Hex(bytes) {
		return bytesToHex(sha256(bytes));
	}
	const fetchImpl = async (url, opts = {}) => {
		if (opts.method === "PUT") {
			const body = new Uint8Array(opts.body);
			const digest = await sha256Hex(body);
			store.set(digest, body);
			return { ok: true, status: 200, json: async () => ({ sha256: digest, size: body.length }), text: async () => "" };
		}
		const parts = url.split("/");
		const key = parts[parts.length - 1];
		const bytes = store.get(key);
		if (!bytes) return { ok: false, status: 404, text: async () => "not found" };
		return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
	};
	return { fetchImpl };
}

function makeFakePublish(published) {
	return async (event) => {
		published.push(event);
		return { ok: true };
	};
}

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await db.table("files_nodes").clear();
	await db.table("clock").clear();
	await db.table("files_shares").clear();
	await db.table("files_shareKeys").clear();
	await db.table("files_shareGrantees").clear();
	await db.table("files_keys").clear();
	dbKeySig.value = crypto.getRandomValues(new Uint8Array(32));
	shareGrantees.value = new Map();
	await initFiles(OWNER_PUB);
});

test("shareFolder: помечает узел в sharedNodeIds, revokeAccess снимает пометку, когда читателей не осталось", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const folder = await createFolder("Общая папка");
	openFolder(folder.id);

	const published = [];
	const result = await shareFolder(OWNER_PUB, OWNER_PRIV, dbKeySig.value, folder.id, [ALICE_PUB, BOB_PUB], makeFakePublish(published), { serverUrl: "https://blossom.test", privateKey: OWNER_PRIV, fetchImpl });

	assert.ok(!(result instanceof Error));
	assert.ok(sharedNodeIds.value.has(folder.id));
	assert.deepEqual(new Set(await listGrantees(OWNER_PUB, folder.id)), new Set([ALICE_PUB, BOB_PUB]));

	await revokeAccess(OWNER_PUB, OWNER_PRIV, dbKeySig.value, folder.id, ALICE_PUB, makeFakePublish([]));
	assert.ok(sharedNodeIds.value.has(folder.id), "остался Bob — папка всё ещё расшарена");

	await revokeAccess(OWNER_PUB, OWNER_PRIV, dbKeySig.value, folder.id, BOB_PUB, makeFakePublish([]));
	assert.ok(!sharedNodeIds.value.has(folder.id), "читателей не осталось — пометка снята");
});

test("initShares: восстанавливает sharedNodeIds из files_shares после 'перезагрузки'", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const folder = await createFolder("Общая папка");
	openFolder(folder.id);
	await shareFolder(OWNER_PUB, OWNER_PRIV, dbKeySig.value, folder.id, [ALICE_PUB], makeFakePublish([]), { serverUrl: "https://blossom.test", privateKey: OWNER_PRIV, fetchImpl });

	shareGrantees.value = new Map(); // эмулируем "новую вкладку"
	await initShares(OWNER_PUB);

	assert.ok(sharedNodeIds.value.has(folder.id));
});

test("closeAccessForAll: одна ротация ключа, читателей нет, пометка и строка «Я делюсь» сняты", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const folder = await createFolder("Фото с дачи");
	await shareFolder(OWNER_PUB, OWNER_PRIV, dbKeySig.value, folder.id, [ALICE_PUB, BOB_PUB], makeFakePublish([]), { serverUrl: "https://blossom.test", privateKey: OWNER_PRIV, fetchImpl });
	assert.equal(mySharesList(shareGrantees.value, projected.value.nodes).length, 1);

	const n = await closeAccessForAll(OWNER_PUB, OWNER_PRIV, dbKeySig.value, folder.id, makeFakePublish([]));
	assert.equal(n, 2);
	assert.deepEqual(await listGrantees(OWNER_PUB, folder.id), []);
	assert.ok(!sharedNodeIds.value.has(folder.id));
	assert.deepEqual(mySharesList(shareGrantees.value, projected.value.nodes), []);

	// после «перезагрузки» папка тоже не считается расшаренной (запись files_shares осталась, читателей нет)
	shareGrantees.value = new Map();
	await initShares(OWNER_PUB);
	assert.ok(!sharedNodeIds.value.has(folder.id));
});

test("shareGrantees: у каждого читателя дата выдачи; mySharesList — имя папки, читатели, «с» = самая ранняя", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const folder = await createFolder("Домашний ассистент");
	const t0 = Date.now();
	await shareFolder(OWNER_PUB, OWNER_PRIV, dbKeySig.value, folder.id, [ALICE_PUB], makeFakePublish([]), { serverUrl: "https://blossom.test", privateKey: OWNER_PRIV, fetchImpl });
	await shareFolder(OWNER_PUB, OWNER_PRIV, dbKeySig.value, folder.id, [BOB_PUB], makeFakePublish([]), { serverUrl: "https://blossom.test", privateKey: OWNER_PRIV, fetchImpl });
	const rows = shareGrantees.value.get(folder.id);
	assert.equal(rows.length, 2);
	for (const r of rows) assert.ok(r.sharedAt >= t0);
	const [item] = mySharesList(shareGrantees.value, projected.value.nodes);
	assert.equal(item.name, "Домашний ассистент");
	assert.equal(item.since, Math.min(...rows.map((r) => r.sharedAt)));
});

test("mySharesList: старые записи без даты — since null; папки, которой нет в дереве, нет и в списке", () => {
	const nodes = new Map([["a", { displayName: "А" }]]);
	const list = mySharesList(new Map([["a", [{ pubkey: "p", sharedAt: null }]], ["gone", [{ pubkey: "p", sharedAt: 5 }]]]), nodes);
	assert.deepEqual(list.map((x) => [x.nodeId, x.since]), [["a", null]]);
});
