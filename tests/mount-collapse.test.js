import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, applyOp, ROOT_ID } from "../src/domain/files/tree.js";
import { createFolder, createFile } from "../src/domain/files/ops.js";
import { planShareCollapse, pickAdoptMountId, shareNameBase } from "../src/domain/files/mount-collapse.js";

function dir(id, name, label, addedAt, parentId = ROOT_ID) {
	return { type: "create", id, kind: "dir", blob: null, parentId, name, origin: null, label, addedAt };
}

test("shareNameBase снимает только хвост « (n)»", () => {
	assert.equal(shareNameBase("Для Андрея"), "Для Андрея");
	assert.equal(shareNameBase("Для Андрея (2)"), "Для Андрея");
	assert.equal(shareNameBase("Для Андрея (2) (3)"), "Для Андрея (2)");
});

test("план: mount на « (2)» с тем же временем уступает точной папке и снимается", () => {
	let S = createInitialState();
	S = applyOp(S, dir("exact", "Для Андрея", { counter: 1, deviceId: "a" }, 1000));
	S = applyOp(S, dir("suffix", "Для Андрея (2)", { counter: 2, deviceId: "b" }, 1000));
	const actions = planShareCollapse(S, [{ nodeId: "suffix", sharedAt: 1000 }]);
	assert.equal(actions.length, 1);
	assert.equal(actions[0].keepId, "exact");
	assert.deepEqual(actions[0].purgeIds, ["suffix"]);
});

test("план: два узла с одним сырым именем — остаётся старшая метка", () => {
	let S = createInitialState();
	S = applyOp(S, dir("older", "Для Андрея", { counter: 1, deviceId: "a" }, 1000));
	S = applyOp(S, dir("newer", "Для Андрея", { counter: 5, deviceId: "b" }, 1000));
	const actions = planShareCollapse(S, [{ nodeId: "newer", sharedAt: 1000 }]);
	assert.equal(actions[0].keepId, "older");
	assert.deepEqual(actions[0].purgeIds, ["newer"]);
});

test("план: папка с детьми и папка с другим временем не сносятся", () => {
	let S = createInitialState();
	S = applyOp(S, dir("with-kids", "Для Андрея", { counter: 1, deviceId: "a" }, 1000));
	S = applyOp(S, createFile(S, "with-kids", "a.txt", "file-1", "blob", { counter: 2, deviceId: "a" }));
	S = applyOp(S, dir("other-time", "Для Андрея", { counter: 1, deviceId: "c" }, 9999));
	S = applyOp(S, dir("mount", "Для Андрея (2)", { counter: 3, deviceId: "b" }, 1000));
	const actions = planShareCollapse(S, [{ nodeId: "mount", sharedAt: 1000 }]);
	assert.equal(actions.length, 0);
	assert.equal(pickAdoptMountId(S, { parentId: ROOT_ID, folderName: "Для Андрея", sharedAt: 1000, mountedIds: new Set() }), null);
});

test("усыновление берёт пустую папку с тем же именем и тем же временем", () => {
	let S = createInitialState();
	const own = createFolder(S, ROOT_ID, "Для Андрея", "own", { counter: 1, deviceId: "me" }, { addedAt: Date.now() });
	S = applyOp(S, own);
	S = applyOp(S, dir("from-log", "Для Андрея", { counter: 2, deviceId: "old" }, 1000));
	assert.equal(pickAdoptMountId(S, { parentId: ROOT_ID, folderName: "Для Андрея", sharedAt: 1000, mountedIds: new Set() }), "from-log");
	assert.equal(pickAdoptMountId(S, { parentId: ROOT_ID, folderName: "Для Андрея", sharedAt: 1000, mountedIds: new Set(["from-log"]) }), null);
});
