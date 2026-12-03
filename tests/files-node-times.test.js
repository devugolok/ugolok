// Даты в «Файлах» (2026-10-21): addedAt / modifiedAt узлов, sharedAt долей.
import "fake-indexeddb/auto";
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { db } from "../src/core/store/database.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { sign } from "../src/core/crypto/sign.js";
import { generateSubtreeKey, encryptShareGrant, encryptSubtreeOp } from "../src/core/crypto/share-key.js";
import { FILE_SUBTREE_OP_KIND, snapshotSubtree } from "../src/domain/files/share.js";
import { mount, applyMountSubtreeEvent } from "../src/domain/files/mount.js";
import { loadMount, saveFileKey, saveTreeState, loadTreeState, addShareGrantee, listShareGranteeRows } from "../src/domain/files/store.js";
import { putStream } from "../src/domain/files/content.js";
import { createInitialState, applyOp, project, ROOT_ID, TRASH_ID } from "../src/domain/files/tree.js";
import { createFolder, createFile, copy } from "../src/domain/files/ops.js";
import { sortEntries } from "../src/domain/files/sort.js";
import { validTime, timeFields, carriedTimes, copiedTimes } from "../src/domain/files/node-times.js";
import { entryAddedAt, entryModifiedAt, withResolvedAddedAt } from "../src/ui/file-dates.js";
import { mountSharedAt } from "../src/ui/mount-label.js";
import { formatFullDate } from "../src/ui/format-until.js";
import { screenSource } from "./helpers/screen-source.js";

const OWNER_PRIV = new Uint8Array(32).fill(4);
const OWNER_PUB = bytesToHex(getPublicKey(OWNER_PRIV));
const ALICE_PRIV = new Uint8Array(32).fill(5);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const dbKey = crypto.getRandomValues(new Uint8Array(32));
let counter = 0;
const label = () => ({ counter: ++counter, deviceId: "device-a" });

before(async () => db.open());
beforeEach(async () => {
	for (const t of ["files_mounts", "files_mountKeys", "files_mount_nodes", "files_mount_file_meta", "files_nodes", "files_keys", "files_shareGrantees"]) await db.table(t).clear();
	counter = 0;
});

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
		if (opts.headers?.Range) {
			const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.Range);
			const start = Number(m[1]);
			const end = Number(m[2]);
			const slice = bytes.subarray(start, end + 1);
			return { ok: true, status: 206, arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) };
		}
		return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
	};
	return { fetchImpl };
}

const netOpts = (fetchImpl) => ({ serverUrl: "https://blossom.test", privateKey: OWNER_PRIV, fetchImpl });

const ADDED = Date.UTC(2026, 9, 20, 10, 0);
const MODIFIED = Date.UTC(2024, 2, 1, 9, 30);

test("node-times: только валидные мс, у опа без дат форма прежняя", () => {
	assert.equal(validTime(5.7), 5);
	for (const bad of [0, -1, NaN, Infinity, "1", null, undefined]) assert.equal(validTime(bad), null);
	assert.deepEqual(timeFields({}), {});
	assert.deepEqual(timeFields({ addedAt: ADDED, modifiedAt: "x" }), { addedAt: ADDED });
	assert.deepEqual(carriedTimes({ addedAt: ADDED, modifiedAt: MODIFIED, name: "n" }), { addedAt: ADDED, modifiedAt: MODIFIED });
	assert.deepEqual(copiedTimes({ addedAt: 1, modifiedAt: MODIFIED }, ADDED), { addedAt: ADDED, modifiedAt: MODIFIED });
	assert.deepEqual(createFolder(createInitialState(), ROOT_ID, "A", "n-a", { counter: 1, deviceId: "d" }), { type: "create", id: "n-a", kind: "dir", blob: null, parentId: ROOT_ID, name: "A", origin: null, label: { counter: 1, deviceId: "d" } });
});

test("tree: даты из create-опа — в узле и в project(); старый оп — без дат; системные узлы — без дат", () => {
	let S = createInitialState();
	S = applyOp(S, createFolder(S, ROOT_ID, "Папка", "n-dir", label(), { addedAt: ADDED }));
	S = applyOp(S, createFile(S, "n-dir", "a.txt", "n-f", "dig", label(), null, null, "text/plain", { addedAt: ADDED, modifiedAt: MODIFIED }));
	S = applyOp(S, { type: "create", id: "n-old", kind: "file", blob: "dig2", parentId: ROOT_ID, name: "old.txt", origin: null, label: label() });
	const R = project(S);
	assert.equal(R.nodes.get("n-dir").addedAt, ADDED);
	assert.equal(R.nodes.get("n-dir").modifiedAt, undefined);
	assert.equal(R.nodes.get("n-f").addedAt, ADDED);
	assert.equal(R.nodes.get("n-f").modifiedAt, MODIFIED);
	assert.equal("addedAt" in R.nodes.get("n-old"), false, "старый оп — даты нет, не выдумываем");
	assert.equal("addedAt" in R.nodes.get(TRASH_ID), false);
	// неизменяемы: повторный create с другими датами — идемпотентный no-op
	S = applyOp(S, { type: "create", id: "n-f", kind: "file", blob: "dig", parentId: "n-dir", name: "a.txt", origin: null, label: label(), addedAt: 1 });
	assert.equal(project(S).nodes.get("n-f").addedAt, ADDED);
});

test("store: даты переживают saveTreeState/loadTreeState", async () => {
	let S = createInitialState();
	S = applyOp(S, createFile(S, ROOT_ID, "a.txt", "n-f", "dig", label(), null, null, "text/plain", { addedAt: ADDED, modifiedAt: MODIFIED }));
	S = applyOp(S, createFolder(S, ROOT_ID, "old", "n-old", label()));
	await saveTreeState(OWNER_PUB, S);
	const L = await loadTreeState(OWNER_PUB);
	assert.equal(L.nodes.get("n-f").addedAt, ADDED);
	assert.equal(L.nodes.get("n-f").modifiedAt, MODIFIED);
	assert.equal("addedAt" in L.nodes.get("n-old"), false);
});

test("copy: копия добавлена «сейчас», «изменён (оригинал)» — как у источника", () => {
	let S = createInitialState();
	S = applyOp(S, createFolder(S, ROOT_ID, "D", "n-d", label(), { addedAt: 1000 }));
	S = applyOp(S, createFile(S, "n-d", "a.txt", "n-f", "dig", label(), null, null, null, { addedAt: 1000, modifiedAt: MODIFIED }));
	const ids = new Map([["n-d", "c-d"], ["n-f", "c-f"]]);
	const ops = copy(S, "n-d", ROOT_ID, ids, label(), ADDED);
	const byId = Object.fromEntries(ops.map((o) => [o.id, o]));
	assert.equal(byId["c-d"].addedAt, ADDED);
	assert.equal(byId["c-f"].addedAt, ADDED);
	assert.equal(byId["c-f"].modifiedAt, MODIFIED);
	assert.equal(byId["c-d"].modifiedAt, undefined);
});

test("sort по «Добавлен»: по дате, без даты — в конце в обе стороны", () => {
	const e = [
		{ id: "a", kind: "file", displayName: "a", addedAt: 300 },
		{ id: "b", kind: "file", displayName: "b" },
		{ id: "c", kind: "file", displayName: "c", addedAt: 100 },
		{ id: "d", kind: "dir", displayName: "d", addedAt: 200 },
	];
	assert.deepEqual(sortEntries(e, "added", "asc").map((x) => x.id), ["d", "c", "a", "b"]);
	assert.deepEqual(sortEntries(e, "added", "desc").map((x) => x.id), ["d", "a", "c", "b"]);
});

test("file-dates: addedAt, иначе журнал загрузок, иначе ничего; modifiedAt — только у файла", () => {
	const up = new Map([["dig", 777]]);
	assert.equal(entryAddedAt({ kind: "file", blob: "dig", addedAt: ADDED }, up), ADDED);
	assert.equal(entryAddedAt({ kind: "file", blob: "dig" }, up), 777);
	assert.equal(entryAddedAt({ kind: "dir" }, up), null);
	assert.equal(entryAddedAt({ kind: "file", blob: "zzz" }, up), null);
	assert.equal(entryModifiedAt({ kind: "file", modifiedAt: MODIFIED }), MODIFIED);
	assert.equal(entryModifiedAt({ kind: "dir", modifiedAt: MODIFIED }), null);
	assert.deepEqual(withResolvedAddedAt([{ id: "x", kind: "file", blob: "dig" }], up)[0].addedAt, 777);
	assert.ok(formatFullDate(ADDED, "ru-RU").includes("2026"));
	assert.equal(formatFullDate(undefined, "ru-RU"), "");
});

test("grantees: sharedAt пишется при выдаче, у старых строк — null", async () => {
	await addShareGrantee(OWNER_PUB, "n-s", ALICE_PUB, ADDED);
	await db.table("files_shareGrantees").put({ ownerPubkey: OWNER_PUB, nodeId: "n-s", granteePubkey: "old" });
	const rows = await listShareGranteeRows(OWNER_PUB, "n-s");
	assert.deepEqual(rows.sort((a, b) => a.pubkey.localeCompare(b.pubkey)), [{ pubkey: ALICE_PUB, sharedAt: ADDED }, { pubkey: "old", sharedAt: null }].sort((a, b) => a.pubkey.localeCompare(b.pubkey)));
});

test("доля: даты узлов едут получателю; sharedAt = created_at гранта; узел-ссылка добавлен тогда же", async () => {
	const { fetchImpl } = makeFakeBlossom();
	let S = createInitialState();
	const rootId = "n-shared";
	S = applyOp(S, createFolder(S, ROOT_ID, "Shared", rootId, label(), { addedAt: 1000 }));
	const bytes = crypto.getRandomValues(new Uint8Array(100));
	const { manifestDigest, fileKey } = await putStream(bytes, { ...netOpts(fetchImpl), name: "A.txt", mime: "text/plain" });
	await saveFileKey(OWNER_PUB, dbKey, manifestDigest, fileKey);
	S = applyOp(S, createFile(S, rootId, "A.txt", "n-a", manifestDigest, label(), null, null, "text/plain", { addedAt: ADDED, modifiedAt: MODIFIED }));
	S = applyOp(S, createFolder(S, rootId, "Old", "n-old", label()));
	const subtreeKeyHex = bytesToHex(generateSubtreeKey());
	const createdAt = Math.floor(ADDED / 1000) + 60;
	const grantEvent = sign({ kind: 30075, content: encryptShareGrant(rootId, subtreeKeyHex, 1, OWNER_PRIV, ALICE_PUB), tags: [["d", "x"], ["p", ALICE_PUB]], created_at: createdAt }, OWNER_PRIV);
	const snapshotOps = await snapshotSubtree(OWNER_PUB, dbKey, S, rootId, subtreeKeyHex, label(), netOpts(fetchImpl));
	const snapshotEvent = sign({ kind: FILE_SUBTREE_OP_KIND, content: encryptSubtreeOp(JSON.stringify(snapshotOps), subtreeKeyHex, 1), tags: [["h", rootId]], created_at: createdAt + 1 }, OWNER_PRIV);

	const res = await mount(ALICE_PUB, ALICE_PRIV, dbKey, createInitialState(), grantEvent, ROOT_ID, "Shared", "n-mount", label());
	assert.equal(res.sharedAt, createdAt * 1000);
	assert.equal(res.op.addedAt, createdAt * 1000);
	assert.equal((await loadMount(ALICE_PUB, "n-mount", dbKey)).sharedAt, createdAt * 1000);

	const M = project(await applyMountSubtreeEvent(ALICE_PUB, dbKey, "n-mount", snapshotEvent));
	assert.equal(M.nodes.get("n-a").addedAt, ADDED);
	assert.equal(M.nodes.get("n-a").modifiedAt, MODIFIED);
	assert.equal("addedAt" in M.nodes.get("n-old"), false);

	assert.equal(mountSharedAt({ sharedAt: createdAt * 1000 }, new Map()), createdAt * 1000);
	assert.equal(mountSharedAt({ mountId: "m" }, new Map([["m", { addedAt: 5 }]])), 5, "старая доля — дата узла-ссылки, если есть");
	assert.equal(mountSharedAt({ mountId: "m" }, new Map([["m", {}]])), null);
});

test("UI: колонка «Добавлен», карточка «Добавлен»/«Изменён (оригинал)», «от ник · дата», upload несёт lastModified", () => {
	const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
	assert.match(read("../src/ui/components/file-table-head.jsx"), /sortKey="added"[^>]*class="file-table__date"/);
	const files = screenSource("files");
	assert.match(files, /\{ modifiedAt: files\[i\]\.lastModified \}/);
	assert.match(files, /<td class="file-table__size file-table__date">/);
	const info = read("../src/ui/components/file-info-dialog.jsx");
	assert.match(info, /t\("files\.addedAt", \{ date: addedAt \}\)/);
	assert.match(info, /t\("files\.modifiedOriginalAt", \{ date: modifiedAt \}\)/);
	const mv = read("../src/ui/components/mounts-view.jsx");
	assert.match(mv, /<td class="file-table__size file-table__date">/);
	// список долей переехал во вкладку «Мне» раздела «Общие» (shared-hub.jsx)
	assert.match(read("../src/ui/components/shared-hub.jsx"), /t\("files\.receivedFrom", \{ name: sharer \}\) : ""[\s\S]*sharedAt !== null \? formatFileDate\(sharedAt/);
	assert.match(read("../src/domain/files/save-to-own.js"), /fileKey: bytesToHex\(newFileKey\), \.\.\.copiedTimes\(node, now\)/);
	for (const loc of ["de", "en", "es", "fr", "it", "ja", "nl", "pl", "pt", "ru", "tr", "zh"]) {
		const f = JSON.parse(read(`../src/ui/i18n/locales/${loc}.json`)).files;
		assert.ok(f.columnAdded && f.addedAt.includes("{{date}}") && f.modifiedOriginalAt.includes("{{date}}"), loc);
		assert.equal(f.uploadedAt, undefined, loc);
	}
});
