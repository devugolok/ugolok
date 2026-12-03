import "fake-indexeddb/auto";
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { sign } from "../src/core/crypto/sign.js";
import { generateSubtreeKey, encryptShareGrant, encryptSubtreeOp } from "../src/core/crypto/share-key.js";
import { dbKeySig } from "../src/ui/signals/auth.js";
import { initFiles, treeState, currentFolderId, openFolder, currentEntries, createFolder as uiCreateFolder, resetFilesSession, applyAndPersist } from "../src/ui/signals/files.js";
import {
	activeMounts,
	mountProjections,
	activeMountRootIds,
	initMounts,
	handleIncomingShareGrant,
	collapseDuplicateShareFolders,
	handleIncomingSubtreeEvent,
	ensureMountProjection,
	saveMountedItemToOwn,
	unmountShare,
	applyIncomingShareRevoke,
} from "../src/ui/signals/mounts.js";
import { snapshotSubtree, FILE_SUBTREE_OP_KIND } from "../src/domain/files/share.js";
import { getManifest, getRange, putStream } from "../src/domain/files/content.js";
import { getFileKey, saveFileKey, getAllMountKeys, loadTreeState, listMounts, saveTreeState } from "../src/domain/files/store.js";
import { resolveMountFileKey } from "../src/domain/files/mount.js";
import { createInitialState, applyOp, ROOT_ID } from "../src/domain/files/tree.js";
import { createFolder, createFile } from "../src/domain/files/ops.js";

const RECIPIENT_PRIV = new Uint8Array(32).fill(20);
const RECIPIENT_PUB = bytesToHex(getPublicKey(RECIPIENT_PRIV));
const OWNER_PRIV = new Uint8Array(32).fill(21);
const OWNER_PUB = bytesToHex(getPublicKey(OWNER_PRIV));

let counter = 0;
function ownerLabel() {
	counter += 1;
	return { counter, deviceId: "owner-device" };
}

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

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await db.table("files_nodes").clear();
	await db.table("clock").clear();
	await db.table("files_keys").clear();
	await db.table("files_mounts").clear();
	await db.table("files_mountKeys").clear();
	await db.table("files_mount_nodes").clear();
	await db.table("files_mount_file_meta").clear();
	await db.table("files_shareRevocations").clear();
	dbKeySig.value = crypto.getRandomValues(new Uint8Array(32));
	counter = 0;
	activeMounts.value = [];
	mountProjections.value = new Map();
	await initFiles(RECIPIENT_PUB);
});

// Владелец расшаривает "Shared" (A.txt) Alice — возвращает грант-событие и
// снимок-событие, как их увидела бы Alice (прямое переиспользование
// share.js's snapshotSubtree, честная перезаливка 6.6b).
async function buildIncomingShare(fetchImpl, folderName) {
	let S = createInitialState();
	const rootId = "n-owner-shared";
	S = applyOp(S, createFolder(S, ROOT_ID, "Shared", rootId, ownerLabel()));
	const bytesA = new Uint8Array(200);
	crypto.getRandomValues(bytesA);
	const { manifestDigest, fileKey } = await putStream(bytesA, { ...netOpts(fetchImpl), name: "A.txt", mime: "text/plain" });
	await saveFileKey(OWNER_PUB, dbKeySig.value, manifestDigest, fileKey);
	const fileA = "n-owner-a";
	S = applyOp(S, createFile(S, rootId, "A.txt", fileA, manifestDigest, ownerLabel()));

	const version = 1;
	const subtreeKeyHex = bytesToHex(generateSubtreeKey());
	const grantContent = encryptShareGrant(rootId, subtreeKeyHex, version, OWNER_PRIV, RECIPIENT_PUB, folderName);
	const grantEvent = sign({ kind: 30075, content: grantContent, tags: [["d", "irrelevant"], ["p", RECIPIENT_PUB]], created_at: 1 }, OWNER_PRIV);

	const snapshotOps = await snapshotSubtree(OWNER_PUB, dbKeySig.value, S, rootId, subtreeKeyHex, ownerLabel(), netOpts(fetchImpl));
	const snapshotContent = encryptSubtreeOp(JSON.stringify(snapshotOps), subtreeKeyHex, version);
	const snapshotEvent = sign({ kind: FILE_SUBTREE_OP_KIND, content: snapshotContent, tags: [["h", rootId]], created_at: 2 }, OWNER_PRIV);

	return { rootId, grantEvent, snapshotEvent, fileA, bytesA };
}

test("handleIncomingShareGrant: монтирует новую долю в дерево получателя, добавляет в activeMounts", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { rootId, grantEvent } = await buildIncomingShare(fetchImpl);

	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");

	assert.equal(activeMounts.value.length, 1);
	assert.equal(activeMounts.value[0].ownerPubkey, OWNER_PUB);
	assert.equal(activeMounts.value[0].rootId, rootId);
	assert.deepEqual(activeMountRootIds.value, [rootId]);

	const entries = currentEntries.value;
	assert.ok(entries.some((e) => e.displayName === "Общая папка"), "узел-ссылка виден в СВОЁМ дереве получателя");
});

test("handleIncomingShareGrant: берёт имя папки из гранта", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const named = await buildIncomingShare(fetchImpl, "Пластинки");
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, named.grantEvent, "Общая папка (abcdef01)");
	assert.ok(currentEntries.value.some((e) => e.displayName === "Пластинки"));
});

test("handleIncomingShareGrant: занятое имя папки получает номер, а не короткий код", async () => {
	await uiCreateFolder("Пластинки");
	const { fetchImpl } = makeFakeBlossom();
	const named = await buildIncomingShare(fetchImpl, "Пластинки");
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, named.grantEvent, "Общая папка (abcdef01)");
	assert.ok(currentEntries.value.some((e) => e.displayName === "Пластинки (2)"));
});

test("handleIncomingShareGrant до открытия Файлов в этой сессии не затирает уже сохранённое дерево", async () => {
	await uiCreateFolder("Секрет");
	const before = await loadTreeState(RECIPIENT_PUB);
	assert.ok([...before.nodes.values()].some((n) => n.name.value === "Секрет"));

	resetFilesSession();
	assert.equal([...treeState.value.nodes.values()].some((n) => n.name?.value === "Секрет"), false);

	const { fetchImpl } = makeFakeBlossom();
	const { grantEvent } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");

	const after = await loadTreeState(RECIPIENT_PUB);
	const names = [...after.nodes.values()].map((n) => n.name.value);
	assert.ok(names.includes("Секрет"), "своя папка на месте");
	assert.ok(names.includes("Общая папка"), "доля примонтирована");

	await initFiles(RECIPIENT_PUB);
	const shown = currentEntries.value.map((e) => e.displayName);
	assert.ok(shown.includes("Секрет"));
	assert.ok(shown.includes("Общая папка"));
});

test("handleIncomingShareGrant: папка из журнала с тем же именем и временем гранта не двоится", async () => {
	const op = createFolder(treeState.value, ROOT_ID, "Для Андрея", "n-old-mount", { counter: 1, deviceId: "dev-old" }, { addedAt: 1000 });
	assert.ok(!(op instanceof Error));
	await applyAndPersist([op], RECIPIENT_PUB);

	const { fetchImpl } = makeFakeBlossom();
	const named = await buildIncomingShare(fetchImpl, "Для Андрея");
	const first = await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, named.grantEvent, "Общая папка");
	assert.equal(first, null);
	const second = await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, named.grantEvent, "Общая папка");
	assert.equal(second, null);

	const shown = currentEntries.value.map((e) => e.displayName).filter((n) => n.startsWith("Для Андрея"));
	assert.deepEqual(shown, ["Для Андрея"]);
	const mounts = await listMounts(RECIPIENT_PUB, dbKeySig.value);
	assert.equal(mounts.length, 1);
	assert.equal(mounts[0].nodeId, "n-old-mount");
	assert.equal(activeMounts.value[0].mountId, "n-old-mount");
});

test("схлопывание переносит долю на старшую папку и снимает пустой дубль", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const named = await buildIncomingShare(fetchImpl, "Для Андрея");
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, named.grantEvent, "Общая папка");
	const createdId = activeMounts.value[0].mountId;
	treeState.value = applyOp(treeState.value, {
		type: "create",
		id: "n-from-log",
		kind: "dir",
		blob: null,
		parentId: ROOT_ID,
		name: "Для Андрея",
		origin: null,
		label: { counter: 0, deviceId: "a-device" },
		addedAt: 1000,
	});
	await saveTreeState(RECIPIENT_PUB, treeState.value);
	await collapseDuplicateShareFolders(RECIPIENT_PUB, dbKeySig.value);

	const mounts = await listMounts(RECIPIENT_PUB, dbKeySig.value);
	assert.equal(mounts.length, 1);
	assert.equal(mounts[0].nodeId, "n-from-log");
	assert.notEqual(mounts[0].nodeId, createdId);
	const shown = currentEntries.value.map((e) => e.displayName).filter((n) => n.startsWith("Для Андрея"));
	assert.deepEqual(shown, ["Для Андрея"]);
	assert.equal(activeMounts.value[0].mountId, "n-from-log");
});

test("handleIncomingShareGrant: повторный тот же грант (owner+rootId) -> идемпотентно, не создаёт вторую папку", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { grantEvent } = await buildIncomingShare(fetchImpl);

	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");

	assert.equal(activeMounts.value.length, 1, "второй такой же грант не монтирует повторно");
	assert.equal(currentEntries.value.filter((e) => e.displayName === "Общая папка").length, 1);
});

// Живой прогон 0.0.27: новый файл в полученной папке не появлялся при повторном открытии, а в
// «Моих файлах» у папки-ссылки было «0 объектов». Проекция обновляется по каждому событию, а не только у открытой доли.
test("handleIncomingSubtreeEvent: применяет снимок к Mount.state и сразу обновляет mountProjections (даже если долю не открывали)", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { grantEvent, snapshotEvent, fileA } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");
	const mountId = activeMounts.value[0].mountId;
	assert.ok(mountProjections.value.has(mountId), "новая доля сразу с (пустой) проекцией — счётчик «0» честный");

	await handleIncomingSubtreeEvent(RECIPIENT_PUB, dbKeySig.value, snapshotEvent);
	assert.ok(mountProjections.value.get(mountId).nodes.has(fileA), "файл виден без открытия доли");
});

test("ensureMountProjection: событие, применённое пока открытие читало базу, не затирается старым снимком", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { grantEvent, snapshotEvent, fileA } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");
	const mountId = activeMounts.value[0].mountId;

	// Открытие доли и приход события — наперегонки: открытие прочитало состояние ДО события (пустое),
	// а в сигнал пишет ПОСЛЕ того, как событие уже положило свежую проекцию.
	const staleState = createInitialState();
	let releaseRead;
	const readGate = new Promise((resolve) => (releaseRead = resolve));
	const opening = ensureMountProjection(RECIPIENT_PUB, mountId, { load: async () => (await readGate, staleState) });
	await handleIncomingSubtreeEvent(RECIPIENT_PUB, dbKeySig.value, snapshotEvent);
	assert.ok(mountProjections.value.get(mountId).nodes.has(fileA));
	releaseRead();
	await opening;
	assert.ok(mountProjections.value.get(mountId).nodes.has(fileA), "свежая проекция события осталась");

	// Следующее открытие — снова из базы, там уже файл.
	await ensureMountProjection(RECIPIENT_PUB, mountId);
	assert.ok(mountProjections.value.get(mountId).nodes.has(fileA));
});

test("initMounts: проекции всех долей загружаются сразу (число объектов у папки-ссылки известно без открытия)", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { grantEvent, snapshotEvent, fileA } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");
	await handleIncomingSubtreeEvent(RECIPIENT_PUB, dbKeySig.value, snapshotEvent);
	const mountId = activeMounts.value[0].mountId;

	activeMounts.value = [];
	mountProjections.value = new Map();
	await initMounts(RECIPIENT_PUB, dbKeySig.value);
	assert.equal(activeMounts.value.length, 1);
	assert.ok(mountProjections.value.get(mountId)?.nodes.has(fileA));
});

test("handleIncomingSubtreeEvent: если долю уже смотрят, повторное событие обновляет projection 'на лету'", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { grantEvent, snapshotEvent, rootId } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");
	const mountId = activeMounts.value[0].mountId;
	await handleIncomingSubtreeEvent(RECIPIENT_PUB, dbKeySig.value, snapshotEvent);
	await ensureMountProjection(RECIPIENT_PUB, mountId);
	assert.equal(mountProjections.value.get(mountId).nodes.size, 4); // A.txt + $root/$trash/$lost+found

	// Второй, независимый create-оп той же доли (та же subtreeKey/версия,
	// найденная ранее в mount() через грант) — публикуется в реальности
	// share.js's routeMove/дальнейшие изменения (вне скоупа этого теста),
	// здесь достаточно синтетического валидного события.
	const keysByVersion = await getAllMountKeys(RECIPIENT_PUB, mountId, dbKeySig.value);
	const version = activeMounts.value[0].currentVersion;
	const nextOp = { type: "create", id: "n-owner-c", kind: "dir", blob: null, parentId: ROOT_ID, name: "C", origin: null, label: ownerLabel() };
	const nextContent = encryptSubtreeOp(JSON.stringify([nextOp]), keysByVersion[version], version);
	const nextEvent = sign({ kind: FILE_SUBTREE_OP_KIND, content: nextContent, tags: [["h", rootId]], created_at: 3 }, OWNER_PRIV);

	await handleIncomingSubtreeEvent(RECIPIENT_PUB, dbKeySig.value, nextEvent);
	assert.equal(mountProjections.value.get(mountId).nodes.size, 5, "projection обновилась без повторного ensureMountProjection");
});

test("saveMountedItemToOwn: копирует файл из доли в СВОЁ дерево, содержимое реально расшифровывается", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { grantEvent, snapshotEvent, fileA, bytesA } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");
	const mountId = activeMounts.value[0].mountId;
	await handleIncomingSubtreeEvent(RECIPIENT_PUB, dbKeySig.value, snapshotEvent);

	const netOptsRecipient = { serverUrl: "https://blossom.test", privateKey: RECIPIENT_PRIV, fetchImpl };
	const ops = await saveMountedItemToOwn(RECIPIENT_PUB, dbKeySig.value, mountId, fileA, ROOT_ID, netOptsRecipient);

	assert.equal(ops.length, 1);
	const entries = currentEntries.value;
	const savedEntry = entries.find((e) => e.displayName === "A.txt");
	assert.ok(savedEntry, "копия появилась в СВОЁМ дереве получателя");

	const ownFileKey = await getFileKey(RECIPIENT_PUB, dbKeySig.value, savedEntry.blob);
	const manifest = await getManifest(savedEntry.blob, netOptsRecipient);
	const roundtrip = await getRange(manifest, ownFileKey, 0, manifest.size, netOptsRecipient);
	assert.deepEqual(roundtrip, bytesA);
});

test("unmountShare: узел-ссылка исчезает из своего дерева, activeMounts/mountProjections очищены", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { grantEvent, snapshotEvent } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");
	const mountId = activeMounts.value[0].mountId;
	await handleIncomingSubtreeEvent(RECIPIENT_PUB, dbKeySig.value, snapshotEvent);
	await ensureMountProjection(RECIPIENT_PUB, mountId);

	await unmountShare(RECIPIENT_PUB, dbKeySig.value, mountId);

	assert.equal(activeMounts.value.length, 0);
	assert.ok(!mountProjections.value.has(mountId));
	assert.ok(!currentEntries.value.some((e) => e.displayName === "Общая папка"));

	const mountRows = await db.table("files_mounts").where("ownerPubkey").equals(RECIPIENT_PUB).toArray();
	assert.equal(mountRows.length, 0);
});

test("initMounts: восстанавливает activeMounts из files_mounts после 'перезагрузки'", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { grantEvent } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Общая папка");

	activeMounts.value = []; // эмулируем "новую вкладку" — в памяти пусто
	await initMounts(RECIPIENT_PUB, dbKeySig.value);

	assert.equal(activeMounts.value.length, 1);
	assert.equal(activeMounts.value[0].ownerPubkey, OWNER_PUB);
});

function revokeRumor(pubkey, nodeId, version) {
	return { pubkey, kind: 3015, content: JSON.stringify({ nodeId, version }) };
}

function grantVersion(rootId, subtreeKeyHex, version) {
	const content = encryptShareGrant(rootId, subtreeKeyHex, version, OWNER_PRIV, RECIPIENT_PUB);
	return sign({ kind: 30075, content, tags: [["d", `v${version}`], ["p", RECIPIENT_PUB]], created_at: version }, OWNER_PRIV);
}

test("отзыв: папка пропадает, файл не открывается, старый грант и перезапуск её не возвращают", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { rootId, grantEvent, snapshotEvent, fileA } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Для Андрея");
	await handleIncomingSubtreeEvent(RECIPIENT_PUB, dbKeySig.value, snapshotEvent);
	const mountId = activeMounts.value[0].mountId;
	assert.ok((await resolveMountFileKey(RECIPIENT_PUB, dbKeySig.value, mountId, fileA)) instanceof Uint8Array);

	await applyIncomingShareRevoke(RECIPIENT_PUB, dbKeySig.value, revokeRumor(OWNER_PUB, rootId, 1));

	assert.equal(activeMounts.value.length, 0);
	assert.equal(currentEntries.value.some((e) => e.displayName === "Для Андрея"), false);
	assert.equal(await resolveMountFileKey(RECIPIENT_PUB, dbKeySig.value, mountId, fileA), undefined);

	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Для Андрея");
	assert.equal(activeMounts.value.length, 0, "старый грант с relay не монтирует отозванную долю");

	activeMounts.value = [{ mountId: "stale", ownerPubkey: OWNER_PUB, rootId, currentVersion: 1 }];
	await initMounts(RECIPIENT_PUB, dbKeySig.value);
	assert.equal(activeMounts.value.length, 0);
});

test("слух отзыва, пришедший раньше гранта, не даёт папке появиться", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { rootId, grantEvent } = await buildIncomingShare(fetchImpl);
	await applyIncomingShareRevoke(RECIPIENT_PUB, dbKeySig.value, revokeRumor(OWNER_PUB, rootId, 1));
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Для Андрея");
	assert.equal(activeMounts.value.length, 0);
	assert.equal(currentEntries.value.some((e) => e.displayName === "Для Андрея"), false);
});

test("отзыв чужим ключом и битый слух папку не снимают", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { rootId, grantEvent } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Для Андрея");
	const stranger = bytesToHex(getPublicKey(new Uint8Array(32).fill(9)));
	await applyIncomingShareRevoke(RECIPIENT_PUB, dbKeySig.value, revokeRumor(stranger, rootId, 1));
	await applyIncomingShareRevoke(RECIPIENT_PUB, dbKeySig.value, { pubkey: OWNER_PUB, content: "не json" });
	assert.equal(activeMounts.value.length, 1);
	assert.ok(currentEntries.value.some((e) => e.displayName === "Для Андрея"));
});

test("новый грант переживает слух старой версии; отзыв новой версии снимает папку и не пускает её назад", async () => {
	const { fetchImpl } = makeFakeBlossom();
	const { rootId, grantEvent } = await buildIncomingShare(fetchImpl);
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantEvent, "Для Андрея");
	const mountId = activeMounts.value[0].mountId;

	const v2key = bytesToHex(generateSubtreeKey());
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantVersion(rootId, v2key, 2), "Для Андрея");
	assert.equal(activeMounts.value.length, 1);
	assert.equal(activeMounts.value[0].mountId, mountId);
	assert.equal(activeMounts.value[0].currentVersion, 2);
	const keys = await getAllMountKeys(RECIPIENT_PUB, mountId, dbKeySig.value);
	assert.equal(keys[2], v2key);
	assert.ok(keys[1]);

	await applyIncomingShareRevoke(RECIPIENT_PUB, dbKeySig.value, revokeRumor(OWNER_PUB, rootId, 1));
	assert.equal(activeMounts.value.length, 1, "слух версии 1 не сносит доступ, выданный заново как версия 2");

	await applyIncomingShareRevoke(RECIPIENT_PUB, dbKeySig.value, revokeRumor(OWNER_PUB, rootId, 2));
	assert.equal(activeMounts.value.length, 0);
	assert.equal(currentEntries.value.some((e) => e.displayName === "Для Андрея"), false);

	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantVersion(rootId, v2key, 2), "Для Андрея");
	assert.equal(activeMounts.value.length, 0);

	const v3key = bytesToHex(generateSubtreeKey());
	await handleIncomingShareGrant(RECIPIENT_PUB, RECIPIENT_PRIV, dbKeySig.value, grantVersion(rootId, v3key, 3), "Снова");
	assert.equal(activeMounts.value.length, 1);
	assert.equal(activeMounts.value[0].currentVersion, 3);
	assert.equal((await getAllMountKeys(RECIPIENT_PUB, activeMounts.value[0].mountId, dbKeySig.value))[3], v3key);
});
