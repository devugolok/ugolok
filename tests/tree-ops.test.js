import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, applyOp, classesPresent, ROOT_ID, TRASH_ID } from "../src/domain/files/tree.js";
import { createFolder, createFile, rename, move, copy, remove, purge, setMime, PreconditionError } from "../src/domain/files/ops.js";

let counter = 0;
function label() {
	counter += 1;
	return { counter, deviceId: "device-a" };
}
function id(prefix) {
	return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

function mkFolder(S, parentId, name) {
	const newId = id("dir");
	const op = createFolder(S, parentId, name, newId, label());
	assert.ok(!(op instanceof PreconditionError), "ожидался успех создания папки");
	return [applyOp(S, op), newId];
}

test("createFolder: успех в пустой папке", () => {
	const S = createInitialState();
	const [, newId] = mkFolder(S, ROOT_ID, "Документы");
	assert.ok(newId);
});

test("createFolder: PreconditionError при занятом имени в той же папке (F-предусловие §4)", () => {
	let S = createInitialState();
	[S] = mkFolder(S, ROOT_ID, "Документы");
	const op = createFolder(S, ROOT_ID, "Документы", id("dir"), label());
	assert.ok(op instanceof PreconditionError);
	assert.equal(op.code, "NAME_TAKEN");
});

test("createFolder: то же имя разрешено в РАЗНЫХ папках", () => {
	let S = createInitialState();
	let a, b;
	[S, a] = mkFolder(S, ROOT_ID, "A");
	[S, b] = mkFolder(S, ROOT_ID, "B");
	const op = createFolder(S, a, "Документы", id("dir"), label());
	assert.ok(!(op instanceof PreconditionError));
	const op2 = createFolder(applyOp(S, op), b, "Документы", id("dir"), label());
	assert.ok(!(op2 instanceof PreconditionError));
});

test("rename: PreconditionError при занятом имени среди СОСЕДЕЙ", () => {
	let S = createInitialState();
	let x, y;
	[S, x] = mkFolder(S, ROOT_ID, "X");
	[S, y] = mkFolder(S, ROOT_ID, "Y");
	const op = rename(S, y, "X", label());
	assert.ok(op instanceof PreconditionError);
});

test("rename: разрешено переименовать в СВОЁ ЖЕ имя (идемпотентно, не конфликт с самим собой)", () => {
	let S = createInitialState();
	let x;
	[S, x] = mkFolder(S, ROOT_ID, "X");
	const op = rename(S, x, "X", label());
	assert.ok(!(op instanceof PreconditionError));
});

test("move: PreconditionError при попытке переместить папку в СВОЁ ЖЕ поддерево (d ∈ subtree(n))", () => {
	let S = createInitialState();
	let a, b;
	[S, a] = mkFolder(S, ROOT_ID, "A");
	[S, b] = mkFolder(S, a, "B"); // B внутри A
	const op = move(S, a, b, label()); // переместить A внутрь B — B в поддереве A
	assert.ok(op instanceof PreconditionError);
	assert.equal(op.code, "CYCLE");
});

test("P4: цель глубже предела подъёма всё равно считается своим поддеревом", () => {
	let S = createInitialState();
	let parent = ROOT_ID;
	let top;
	let deep;
	for (let i = 0; i < 130; i++) {
		const newId = `deep-${i}`;
		const op = createFolder(S, parent, `n${i}`, newId, label());
		assert.ok(!(op instanceof PreconditionError));
		S = applyOp(S, op);
		if (i === 0) top = newId;
		deep = newId;
		parent = newId;
	}
	const op = move(S, top, deep, label());
	assert.ok(op instanceof PreconditionError);
	assert.equal(op.code, "CYCLE");
});

test("move: перемещение папки САМОЙ В СЕБЯ отклонено", () => {
	let S = createInitialState();
	let a;
	[S, a] = mkFolder(S, ROOT_ID, "A");
	const op = move(S, a, a, label());
	assert.ok(op instanceof PreconditionError);
});

test("move: перемещение в НЕ-предка/потомка — успех, O(глубина) не спуском по поддереву", () => {
	let S = createInitialState();
	let a, b, deep;
	[S, a] = mkFolder(S, ROOT_ID, "A");
	[S, b] = mkFolder(S, ROOT_ID, "B");
	[S, deep] = mkFolder(S, a, "Глубокий");
	// В A тысяча узлов — move НЕ должен их обходить (проверка через ascend от d).
	for (let i = 0; i < 200; i++) [S] = mkFolder(S, a, `файл-${i}`);
	const op = move(S, deep, b, label());
	assert.ok(!(op instanceof PreconditionError));
});

test("move: PreconditionError при занятом имени в целевой папке", () => {
	let S = createInitialState();
	let a, b;
	[S, a] = mkFolder(S, ROOT_ID, "A");
	[S, b] = mkFolder(S, ROOT_ID, "B");
	let x;
	[S, x] = mkFolder(S, a, "Общее");
	[S] = mkFolder(S, b, "Общее"); // уже есть "Общее" в B
	const op = move(S, x, b, label());
	assert.ok(op instanceof PreconditionError);
	assert.equal(op.code, "NAME_TAKEN");
});

test("remove: ТОТАЛЬНА даже при коллизии имени в корзине (§4/§5.6 MATH.md — не PreconditionError)", () => {
	let S = createInitialState();
	let a, b, x, y;
	[S, a] = mkFolder(S, ROOT_ID, "A");
	[S, b] = mkFolder(S, ROOT_ID, "B");
	[S, x] = mkFolder(S, a, "фото.jpg");
	[S, y] = mkFolder(S, b, "фото.jpg");
	S = applyOp(S, remove(S, x, label()));
	S = applyOp(S, remove(S, y, label()));
	assert.equal(S.nodes.get(x).par.value, TRASH_ID);
	assert.equal(S.nodes.get(y).par.value, TRASH_ID);
});

test("copy: ТОТАЛЬНА, авто-суффикс при коллизии имени в месте назначения (§4 — не PreconditionError)", () => {
	let S = createInitialState();
	let a, b, x;
	[S, a] = mkFolder(S, ROOT_ID, "A");
	[S, b] = mkFolder(S, ROOT_ID, "B");
	[S, x] = mkFolder(S, a, "Общее");
	[S] = mkFolder(S, b, "Общее");
	const newIds = new Map([[x, id("dir")]]);
	const ops = copy(S, x, b, newIds, label());
	assert.equal(ops.length, 1);
	assert.notEqual(ops[0].name, "Общее");
	assert.match(ops[0].name, /Общее \(копия/);
});

test("copy: копирует поддерево ЦЕЛИКОМ (несколько уровней), сохраняя структуру", () => {
	let S = createInitialState();
	let a, sub, leaf;
	[S, a] = mkFolder(S, ROOT_ID, "A");
	[S, sub] = mkFolder(S, a, "Sub");
	[S, leaf] = mkFolder(S, sub, "Leaf");
	const newIds = new Map([
		[a, id("dir")],
		[sub, id("dir")],
		[leaf, id("dir")],
	]);
	const ops = copy(S, a, ROOT_ID, newIds, label());
	assert.equal(ops.length, 3);
	const byId = new Map(ops.map((op) => [op.id, op]));
	const newA = newIds.get(a);
	const newSub = newIds.get(sub);
	const newLeaf = newIds.get(leaf);
	assert.equal(byId.get(newSub).parentId, newA);
	assert.equal(byId.get(newLeaf).parentId, newSub);
});

test("copy: разрешено копировать папку ВНУТРЬ САМОЙ СЕБЯ (§4 — условие на subtree здесь не требуется)", () => {
	let S = createInitialState();
	let a;
	[S, a] = mkFolder(S, ROOT_ID, "A");
	const newIds = new Map([[a, id("dir")]]);
	const ops = copy(S, a, a, newIds, label());
	assert.equal(ops.length, 1);
	assert.equal(ops[0].parentId, a);
});

test("purge: монотонный флаг, идемпотентен", () => {
	let S = createInitialState();
	let x;
	[S, x] = mkFolder(S, ROOT_ID, "X");
	S = applyOp(S, remove(S, x, label()));
	S = applyOp(S, purge(S, x));
	assert.equal(S.nodes.get(x).purged, true);
	S = applyOp(S, purge(S, x)); // повтор — не должен падать/менять
	assert.equal(S.nodes.get(x).purged, true);
});

test("createFile: kind='file', blob=дайджест, неизменяемы после создания", () => {
	let S = createInitialState();
	const newId = id("file");
	const op = createFile(S, ROOT_ID, "фото.jpg", newId, "digest-abc123", label());
	assert.ok(!(op instanceof PreconditionError));
	S = applyOp(S, op);
	const node = S.nodes.get(newId);
	assert.equal(node.kind, "file");
	assert.equal(node.blob, "digest-abc123");
});

test("createFile: PreconditionError при занятом имени (та же проверка, что у папки)", () => {
	let S = createInitialState();
	[S] = mkFolder(S, ROOT_ID, "дубль");
	const op = createFile(S, ROOT_ID, "дубль", id("file"), "digest-x", label());
	assert.ok(op instanceof PreconditionError);
});

test("createFile: origin — пассивная метка, по умолчанию null, можно задать", () => {
	let S = createInitialState();
	const opNoOrigin = createFile(S, ROOT_ID, "a.jpg", id("file"), "d1", label());
	S = applyOp(S, opNoOrigin);
	assert.equal(S.nodes.get(opNoOrigin.id).origin.value, null);

	const opWithOrigin = createFile(S, ROOT_ID, "b.jpg", id("file"), "d2", label(), "chat:alice");
	S = applyOp(S, opWithOrigin);
	assert.equal(S.nodes.get(opWithOrigin.id).origin.value, "chat:alice");
});

// Этап 57 — журнал операций (KIND_FILES_OP) уже NIP-44-шифруется владельцем
// самому себе, поэтому провезти fileKey прямо внутри create-операции безопасно
// (без него второе устройство видит структуру/digest, но никогда не сможет
// расшифровать содержимое — найдено живой проверкой реального аккаунта).
test("createFile: необязательный fileKeyHex попадает в op, применение к дереву им не мешает (applyOp читает только известные поля)", () => {
	let S = createInitialState();
	const opWithKey = createFile(S, ROOT_ID, "секрет.jpg", id("file"), "digest-key", label(), null, "aabbcc");
	assert.equal(opWithKey.fileKey, "aabbcc");
	S = applyOp(S, opWithKey);
	assert.equal(S.nodes.get(opWithKey.id).blob, "digest-key", "лишнее поле fileKey не мешает обычному применению create");
});

test("createFile: БЕЗ fileKeyHex — поле fileKey в op отсутствует вовсе (не undefined-значение, JSON.stringify не потащит мусор в журнал)", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "обычный.jpg", id("file"), "digest-plain", label());
	assert.equal("fileKey" in op, false);
});

// Этап E — classCount (DESIGN.md "Этап E, E1"): индекс [audio,video,image,other],
// поддерживается на create/purge/setPar, СИММЕТРИЧНО по mime≠null.
test("classCount: create с mime увеличивает счётчик своего класса у родителя", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "трек.mp3", id("file"), "d1", label(), null, null, "audio/mpeg");
	S = applyOp(S, op);
	assert.equal(S.classCount.get(ROOT_ID)[0], 1, "audio=index0");
	assert.deepEqual([...S.classCount.get(ROOT_ID).slice(1)], [0, 0, 0]);
});

test("classCount: create БЕЗ mime (mime=null, старая запись) НЕ трогает счётчик", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "безымянный", id("file"), "d1", label());
	S = applyOp(S, op);
	assert.equal(S.classCount.has(ROOT_ID), false, "ни одного известного класса — записи в индексе нет вовсе");
});

test("classCount: create директории НИКОГДА не трогает classCount (директории не классифицируются)", () => {
	let S = createInitialState();
	const [, ] = mkFolder(S, ROOT_ID, "Папка");
	assert.equal(S.classCount.has(ROOT_ID), false);
});

test("classCount: purge файла С mime декрементирует счётчик его родителя", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "клип.mp4", id("file"), "d1", label(), null, null, "video/mp4");
	S = applyOp(S, op);
	assert.equal(S.classCount.get(ROOT_ID)[1], 1, "video=index1");
	S = applyOp(S, purge(S, op.id));
	assert.equal(S.classCount.get(ROOT_ID)[1], 0);
});

test("classCount: purge файла БЕЗ mime — не декрементирует (никогда не инкрементировал, порчи в минус быть не должно)", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "безымянный", id("file"), "d1", label());
	S = applyOp(S, op);
	S = applyOp(S, purge(S, op.id));
	assert.ok(!S.classCount.get(ROOT_ID) || S.classCount.get(ROOT_ID)[0] === 0, "ни один индекс не ушёл в отрицательное значение");
});

test("classCount: setPar (move) переносит +1/-1 между старым и новым родителем", () => {
	let S = createInitialState();
	let dirId;
	[S, dirId] = mkFolder(S, ROOT_ID, "Картинки");
	const op = createFile(S, ROOT_ID, "фото.png", id("file"), "d1", label(), null, null, "image/png");
	S = applyOp(S, op);
	assert.equal(S.classCount.get(ROOT_ID)[2], 1, "image=index2");
	S = applyOp(S, move(S, op.id, dirId, label()));
	assert.equal(S.classCount.get(ROOT_ID)[2], 0, "у старого родителя декремент");
	assert.equal(S.classCount.get(dirId)[2], 1, "у нового родителя инкремент");
});

test("classCount: rename (setName) не трогает classCount вовсе", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "a.png", id("file"), "d1", label(), null, null, "image/png");
	S = applyOp(S, op);
	S = applyOp(S, rename(S, op.id, "b.png", label()));
	assert.equal(S.classCount.get(ROOT_ID)[2], 1, "счётчик не изменился при переименовании");
});

test("classCount: 'other' (неизвестный медиа-тип, но mime известен) тоже считается — индекс 3", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "документ.pdf", id("file"), "d1", label(), null, null, "application/pdf");
	S = applyOp(S, op);
	assert.equal(S.classCount.get(ROOT_ID)[3], 1, "other=index3");
});

// setMime — монотонная дозаливка (⊥→v), DESIGN.md "Этап E, E1-доп".
test("setMime: дозаливка старому узлу проставляет mime и инкрементирует classCount", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "старый.mp3", id("file"), "d1", label());
	S = applyOp(S, op);
	assert.equal(S.nodes.get(op.id).mime, null);
	S = applyOp(S, setMime(S, op.id, "audio/mpeg"));
	assert.equal(S.nodes.get(op.id).mime, "audio/mpeg");
	assert.equal(S.classCount.get(ROOT_ID)[0], 1);
});

test("setMime: повторная дозаливка ТЕМ ЖЕ значением — идемпотентный no-op (classCount не растёт дважды)", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "старый.mp3", id("file"), "d1", label());
	S = applyOp(S, op);
	S = applyOp(S, setMime(S, op.id, "audio/mpeg"));
	S = applyOp(S, setMime(S, op.id, "audio/mpeg")); // гонка двух устройств, вычисливших одно и то же
	assert.equal(S.classCount.get(ROOT_ID)[0], 1, "не 2 — идемпотентно");
});

test("setMime: на ещё не увиденный create — буферизуется в pending и разрешается, когда create приходит", () => {
	let S = createInitialState();
	const newId = id("file");
	S = applyOp(S, setMime(S, newId, "image/png")); // create ещё не пришёл
	assert.equal(S.nodes.has(newId), false);
	const createOp = { type: "create", id: newId, kind: "file", blob: "d1", parentId: ROOT_ID, name: "потом.png", origin: null, label: label() };
	S = applyOp(S, createOp);
	assert.equal(S.nodes.get(newId).mime, "image/png", "буферизованный setMime применился следом за create");
	assert.equal(S.classCount.get(ROOT_ID)[2], 1);
});

test("setMime: на purged узел — mime проставляется (для истории), но classCount НЕ трогается (узел не живой)", () => {
	let S = createInitialState();
	const op = createFile(S, ROOT_ID, "удалённый.mp3", id("file"), "d1", label());
	S = applyOp(S, op);
	S = applyOp(S, purge(S, op.id));
	S = applyOp(S, setMime(S, op.id, "audio/mpeg"));
	assert.equal(S.nodes.get(op.id).mime, "audio/mpeg");
	assert.equal(S.classCount.has(ROOT_ID), false, "purged — classCount не инкрементирован");
});

test("classesPresent: пустая папка — все четыре класса false", () => {
	const S = createInitialState();
	assert.deepEqual(classesPresent(S, ROOT_ID), { audio: false, video: false, image: false, other: false });
});

// Редизайн интерфейса, этап 3 (DESIGN.md) — КОНТРАКТ ИЗМЕНЁН явным решением:
// "other" (файлы) теперь выставляется наружу, как остальные три класса
// (было — намеренно скрыт, "'other' наружу не выставляется").
test("classesPresent: Θ(1) через classCount — отражает реальное присутствие каждого класса, включая other", () => {
	let S = createInitialState();
	S = applyOp(S, createFile(S, ROOT_ID, "a.mp3", id("file"), "d1", label(), null, null, "audio/mpeg"));
	S = applyOp(S, createFile(S, ROOT_ID, "b.pdf", id("file"), "d2", label(), null, null, "application/pdf"));
	const present = classesPresent(S, ROOT_ID);
	assert.deepEqual(present, { audio: true, video: false, image: false, other: true });
});
