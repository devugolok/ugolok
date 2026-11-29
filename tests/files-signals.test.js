import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { ROOT_ID, TRASH_ID } from "../src/domain/files/tree.js";
import { createClipboard } from "../src/domain/files/clipboard.js";
import { dbKeySig } from "../src/ui/signals/auth.js";
import {
	initFiles,
	treeState,
	currentFolderId,
	currentEntries,
	systemNodeName,
	breadcrumbPath,
	clipboard,
	clipboardHasContent,
	canUndo,
	createFolder,
	createFileEntry,
	backfillMime,
	getFileKeyFor,
	renameNode,
	moveNode,
	removeNode,
	purgeNode,
	copySelection,
	cutSelection,
	pasteHere,
	undo,
	openFolder,
} from "../src/ui/signals/files.js";

const OWNER = "owner-signals-test";

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await db.table("files_nodes").clear();
	await db.table("clock").clear();
	await db.table("files_keys").clear();
	dbKeySig.value = crypto.getRandomValues(new Uint8Array(32));
	// privKey/publish не переданы (undefined) — этот файл тестирует ЛОКАЛЬНОЕ
	// поведение сигнального моста, не сетевую синхронизацию (files-sync.test.js).
	// initFiles/queueForPublish оба безопасно no-op без них (CONTRACTS.md, И5).
	await initFiles(OWNER);
	clipboard.value = createClipboard();
});

after(() => {
	db.close();
});

// Живой тест 2026-10-21: пустая служебная lost+found в корне не показывается;
// имена системных узлов — по локали (systemNodeName), не зашитые в CRDT.
test("initFiles: пустое хранилище -> в корне только Корзина (пустая lost+found скрыта)", async () => {
	assert.equal(currentFolderId.value, ROOT_ID);
	assert.deepEqual(currentEntries.value.map((e) => e.id), ["$trash"]);
	assert.deepEqual(currentEntries.value.map((e) => e.displayName), [systemNodeName("$trash", "Корзина")]);
	assert.deepEqual(
		breadcrumbPath.value.map((p) => p.name),
		[systemNodeName(ROOT_ID)],
	);
});

test("createFolder: появляется в currentEntries, персистентна между initFiles", async () => {
	const op = await createFolder("Документы");
	assert.ok(op.id);
	// Внутри самой созданной папки (не в корне — там ещё Корзина/lost+found).
	openFolder(op.id);
	const parent = await createFolder("Вложенная"); // тест на возможность создать НУТРИ
	assert.ok(!(parent instanceof Error));
	assert.equal(currentEntries.value.length, 1);
	assert.equal(currentEntries.value[0].displayName, "Вложенная");

	await initFiles(OWNER); // 'перезагрузка'
	openFolder(op.id);
	assert.equal(currentEntries.value.length, 1, "пережило перезагрузку хранилища");
});

test("createFolder: PreconditionError при занятом имени, не роняет приложение", async () => {
	const parent = await createFolder("Родитель");
	openFolder(parent.id);
	await createFolder("Дубль");
	const result = await createFolder("Дубль");
	assert.equal(result.name, "PreconditionError");
	assert.equal(currentEntries.value.length, 1, "второй вызов не создал узел");
});

test("createFileEntry: создаёт узел kind='file' с указанным digest, появляется в currentEntries, сохраняет ключ", async () => {
	const fileKey = crypto.getRandomValues(new Uint8Array(32));
	const op = await createFileEntry("фото.jpg", "digest-xyz", fileKey);
	assert.ok(op.id);
	const entry = currentEntries.value.find((e) => e.id === op.id);
	assert.ok(entry);
	assert.equal(entry.kind, "file");
	assert.equal(entry.blob, "digest-xyz");

	const gotKey = await getFileKeyFor("digest-xyz");
	assert.deepEqual(gotKey, fileKey);
});

// Этап E — mime передаётся В МОМЕНТ создания (files.jsx's upload знает
// file.type сразу), классифицируется в currentEntries/classCount немедленно.
test("createFileEntry: mime денормализуется сразу — entry.mime и classCount видны без ожидания дозаливки", async () => {
	const fileKey = crypto.getRandomValues(new Uint8Array(32));
	const op = await createFileEntry("трек.mp3", "digest-audio", fileKey, null, "audio/mpeg");
	const entry = currentEntries.value.find((e) => e.id === op.id);
	assert.equal(entry.mime, "audio/mpeg");
	assert.equal(treeState.value.classCount.get(ROOT_ID)[0], 1);
});

test("backfillMime: старый узел (mime=null) — дозаливка проставляет mime, классифицируется в classCount", async () => {
	const fileKey = crypto.getRandomValues(new Uint8Array(32));
	const op = await createFileEntry("старый.png", "digest-old", fileKey);
	assert.equal(currentEntries.value.find((e) => e.id === op.id).mime, null);

	await backfillMime(op.id, "image/png");

	const entry = currentEntries.value.find((e) => e.id === op.id);
	assert.equal(entry.mime, "image/png");
	assert.equal(treeState.value.classCount.get(ROOT_ID)[2], 1);
});

test("openFolder/breadcrumbPath: навигация внутрь и хлебные крошки отражают путь", async () => {
	const op = await createFolder("A");
	openFolder(op.id);
	assert.equal(currentFolderId.value, op.id);
	assert.deepEqual(
		breadcrumbPath.value.map((p) => p.name),
		// Имя корня — по локали окружения (на CI — en): берём его из systemNodeName.
		[systemNodeName(ROOT_ID, "Файлы"), "A"],
	);
});

test("renameNode/moveNode: применяются и переживают перезагрузку", async () => {
	const container = await createFolder("Контейнер");
	openFolder(container.id);
	const a = await createFolder("A");
	const b = await createFolder("B");
	await renameNode(a.id, "A-переименовано");
	await moveNode(a.id, b.id);

	await initFiles(OWNER);
	openFolder(b.id);
	assert.equal(currentEntries.value.length, 1);
	assert.equal(currentEntries.value[0].displayName, "A-переименовано");
});

test("removeNode: узел уходит в корзину, restoreNode(=moveNode обратно) восстанавливает", async () => {
	const container = await createFolder("Контейнер");
	openFolder(container.id);
	const a = await createFolder("A");
	await removeNode(a.id);
	assert.equal(currentEntries.value.length, 0, "пропал из текущей папки");
	assert.equal(treeState.value.nodes.get(a.id).par.value, TRASH_ID);

	await moveNode(a.id, container.id); // "восстановить" — это тоже move, §5.6 MATH.md
	assert.equal(currentEntries.value.length, 1);
});

test("purgeNode: НЕ попадает в undo-стек (canUndo остаётся как было до purge)", async () => {
	const a = await createFolder("A");
	await removeNode(a.id);
	const canUndoBeforePurge = canUndo.value;
	await purgeNode(a.id);
	assert.equal(canUndo.value, canUndoBeforePurge, "purge не добавил новую запись в undo-стек");
});

test("undo: отменяет последнее действие (rename)", async () => {
	const a = await createFolder("A");
	await renameNode(a.id, "Новое имя");
	assert.equal(canUndo.value, true);
	await undo();
	assert.equal(treeState.value.nodes.get(a.id).name.value, "A");
});

test("P9: undo не возвращается, пока часы файлов не записаны", async () => {
	const a = await createFolder("A");
	await renameNode(a.id, "Новое имя");
	const clock = db.table("clock");
	const origPut = clock.put.bind(clock);
	let releaseGate;
	const gate = new Promise((resolve) => {
		releaseGate = resolve;
	});
	let putStarted = false;
	clock.put = (row) => {
		putStarted = true;
		return gate.then(() => origPut(row));
	};
	try {
		const pending = undo();
		for (let i = 0; i < 20 && !putStarted; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(putStarted, true);
		let settled = false;
		pending.then(() => {
			settled = true;
		}, () => {
			settled = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(settled, false);
		releaseGate();
		await pending;
		const row = await db.table("clock").get([OWNER, "files-lamport"]);
		assert.equal(typeof row.value, "number");
		assert.equal(treeState.value.nodes.get(a.id).name.value, "A");
	} finally {
		clock.put = origPut;
		releaseGate();
	}
});

test("copySelection/pasteHere: копия появляется в целевой папке, оригинал остаётся", async () => {
	const container = await createFolder("Контейнер");
	openFolder(container.id);
	const a = await createFolder("A");
	const b = await createFolder("B");
	copySelection([a.id]);
	assert.equal(clipboard.value.state, "copied");
	openFolder(b.id);
	await pasteHere();

	assert.equal(currentEntries.value.length, 1);
	assert.notEqual(currentEntries.value[0].id, a.id, "копия — НОВЫЙ узел, не тот же id");
	assert.equal(clipboard.value.state, "empty", "буфер сброшен после вставки");

	openFolder(container.id);
	assert.ok(currentEntries.value.some((e) => e.id === a.id), "оригинал остался на месте");
});

test("pasteHere(destId): вставка в папку без перехода в неё", async () => {
	const container = await createFolder("Контейнер");
	openFolder(container.id);
	const a = await createFolder("A");
	const b = await createFolder("B");
	copySelection([a.id]);
	assert.equal(currentFolderId.value, container.id);
	await pasteHere(b.id);
	assert.equal(currentFolderId.value, container.id, "текущая папка не меняется");
	openFolder(b.id);
	assert.equal(currentEntries.value.length, 1);
	assert.notEqual(currentEntries.value[0].id, a.id);
});

test("clipboardHasContent: false пока нет живого copy/cut", async () => {
	assert.equal(clipboardHasContent.value, false);
	copySelection([]);
	assert.equal(clipboardHasContent.value, false);
	const a = await createFolder("A");
	copySelection([a.id]);
	assert.equal(clipboardHasContent.value, true);
	await pasteHere();
	assert.equal(clipboardHasContent.value, false);
});

test("pasteHere при пустом буфере — no-op, не throw", async () => {
	assert.equal(clipboard.value.state, "empty");
	const before = currentEntries.value.map((e) => e.id);
	await assert.doesNotReject(() => pasteHere());
	assert.equal(clipboard.value.state, "empty");
	assert.deepEqual(currentEntries.value.map((e) => e.id), before);
});

test("cutSelection/pasteHere: узел ПЕРЕМЕЩАЕТСЯ (не копируется), тот же id", async () => {
	const container = await createFolder("Контейнер");
	openFolder(container.id);
	const a = await createFolder("A");
	const b = await createFolder("B");
	cutSelection([a.id]);
	openFolder(b.id);
	await pasteHere();

	assert.equal(currentEntries.value.length, 1);
	assert.equal(currentEntries.value[0].id, a.id, "перемещение сохраняет id");

	openFolder(container.id);
	assert.ok(!currentEntries.value.some((e) => e.id === a.id), "оригинала в исходной папке больше нет");
});

test("pasteHere с Cut: узел, удалённый другой репликой ДО paste — no-op для него, не ошибка (§4.1 MATH.md)", async () => {
	const container = await createFolder("Контейнер");
	openFolder(container.id);
	const a = await createFolder("A");
	const b = await createFolder("B");
	cutSelection([a.id]);
	await purgeNode(a.id); // "другая реплика" удалила узел насовсем, пока он в буфере
	const parLabelBefore = { ...treeState.value.nodes.get(a.id).par.label };

	openFolder(b.id);
	await assert.doesNotReject(() => pasteHere());
	assert.equal(currentEntries.value.length, 0, "purged-узел не 'воскрес' вставкой");
	// Сильнее, чем просто "не виден": операция НЕ должна была вообще
	// сконструироваться для purged-узла (project() и сам не показал бы его
	// независимо от par — эта проверка ловит именно отсутствие лишнего
	// setPar, а не только видимость в UI).
	assert.deepEqual(
		treeState.value.nodes.get(a.id).par.label,
		parLabelBefore,
		"метка par purged-узла не должна была измениться — операция для него не строилась вовсе",
	);
});

// ---- ТЗ-03: освобождение места убирает записи «Файлов» ----
import { trashNodesForBlobs } from "../src/ui/signals/files.js";

test("trashNodesForBlobs: узлы, ссылающиеся на стёртые блобы, уходят в корзину; остальные не тронуты", async () => {
	const key = crypto.getRandomValues(new Uint8Array(32));
	const D1 = "a".repeat(64), D2 = "b".repeat(64), D3 = "c".repeat(64);
	await createFileEntry("удалённый.txt", D1, key, null, "text/plain");
	await createFileEntry("копия-того-же.txt", D1, key, null, "text/plain"); // два узла на один блоб
	await createFileEntry("останется.txt", D2, key, null, "text/plain");
	await createFileEntry("другой.txt", D3, key, null, "text/plain");

	const n = await trashNodesForBlobs([D1]);
	assert.equal(n, 2);
	const live = currentEntries.value.map((e) => e.displayName);
	assert.equal(live.includes("удалённый.txt"), false);
	assert.equal(live.includes("копия-того-же.txt"), false);
	assert.deepEqual(live.filter((x) => x.endsWith(".txt")).sort(), ["другой.txt", "останется.txt"]);
	// они в корзине, а не стёрты насовсем
	const inTrash = [...treeState.value.nodes.values()].filter((nd) => nd.kind === "file" && nd.par.value === TRASH_ID).map((nd) => nd.name.value).sort();
	assert.deepEqual(inTrash, ["копия-того-же.txt", "удалённый.txt"]);
	// отмена не возвращает мёртвые файлы: она откатывает последнее ДЕЙСТВИЕ ЧЕЛОВЕКА (создание), а не наше
	await undo();
	assert.equal(currentEntries.value.map((e) => e.displayName).includes("удалённый.txt"), false);
});

test("trashNodesForBlobs: повторный вызов и узлы уже в корзине — ничего не делают", async () => {
	const key = crypto.getRandomValues(new Uint8Array(32));
	const D = "d".repeat(64);
	const op = await createFileEntry("a.txt", D, key, null, "text/plain");
	assert.equal(await trashNodesForBlobs([D]), 1);
	assert.equal(await trashNodesForBlobs([D]), 0);
	assert.equal(await trashNodesForBlobs(["e".repeat(64)]), 0);
	assert.ok(op);
});

// ---- «освободить место» и доли: что предупреждать до подтверждения ----
import { shareRiskForBlobs } from "../src/ui/signals/files.js";

test("shareRiskForBlobs: оригинал узла в общей папке -> original; копия доли среди блобов -> ownCopy; обычный файл -> ничего", async () => {
	const key = crypto.getRandomValues(new Uint8Array(32));
	const DA = "1".repeat(64), DB = "2".repeat(64);
	const opA = await createFileEntry("в-доле.txt", DA, key, null, "text/plain");
	await createFileEntry("обычный.txt", DB, key, null, "text/plain");
	const fileA = treeState.value.nodes.get(opA.id);
	assert.deepEqual(shareRiskForBlobs([DB], new Set([fileA.par.value])), { ownCopy: false, original: false });
	// расшарен сам узел
	assert.deepEqual(shareRiskForBlobs([DA], new Set([opA.id])), { ownCopy: false, original: true });
	// расшарена папка-предок: root не считается, а прямой грант на родителя — да
	assert.deepEqual(shareRiskForBlobs([DA], new Set(["не-тот-узел"])), { ownCopy: false, original: false });
	// среди стираемых блобов — копия, залитая для доли
	assert.deepEqual(shareRiskForBlobs(["9".repeat(64)], new Set(), new Set(["9".repeat(64)])), { ownCopy: true, original: false });
});
