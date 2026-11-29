import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, applyOp, project, ROOT_ID } from "../src/domain/files/tree.js";
import { createFolder } from "../src/domain/files/ops.js";
import { granteeNames, displayName, unseenMountCount, mountForNode, loadSeenMounts, saveSeenMounts, mountRootCount, folderObjectCount } from "../src/ui/shared-hub-model.js";

const profiles = { aa: { name: "naysy" }, bb: { name: "andrei" }, cc: { name: "olga" } };

test("granteeNames: имена через запятую, лишние — числом, без профиля — начало ключа", () => {
	assert.equal(granteeNames([{ pubkey: "aa" }, { pubkey: "bb" }], profiles), "naysy, andrei");
	assert.equal(granteeNames([{ pubkey: "aa" }, { pubkey: "bb" }, { pubkey: "cc" }, { pubkey: "0123456789abcdef" }], profiles), "naysy, andrei +2");
	assert.equal(granteeNames([{ pubkey: "0123456789abcdef" }], profiles), "01234567");
	assert.equal(granteeNames([], profiles), "");
	assert.equal(displayName("aa", profiles), "naysy");
});

test("unseenMountCount / mountForNode", () => {
	const mounts = [{ mountId: "m1" }, { mountId: "m2" }];
	assert.equal(unseenMountCount(mounts, new Set()), 2);
	assert.equal(unseenMountCount(mounts, ["m1"]), 1);
	assert.equal(unseenMountCount(mounts, new Set(["m1", "m2", "старый"])), 0);
	assert.equal(mountForNode(mounts, "m2").mountId, "m2");
	assert.equal(mountForNode(mounts, "x"), null);
});

test("seen-хранилище: круг сохранения/чтения, мусор и сбой хранилища не роняют", () => {
	const mem = new Map();
	const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
	assert.deepEqual([...loadSeenMounts("me", storage)], []);
	saveSeenMounts("me", [{ mountId: "m1" }], storage);
	assert.deepEqual([...loadSeenMounts("me", storage)], ["m1"]);
	mem.set("ugolok.files.sharedSeen.me", "{не json");
	assert.deepEqual([...loadSeenMounts("me", storage)], []);
	const broken = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); } };
	assert.deepEqual([...loadSeenMounts("me", broken)], []);
	assert.deepEqual([...saveSeenMounts("me", [{ mountId: "m9" }], broken)], ["m9"]);
});

test("mountRootCount: технические $trash/$lost+found не считаются; нет проекции — null", () => {
	let S = createInitialState();
	S = applyOp(S, createFolder(S, ROOT_ID, "Документы", "d1", { counter: 1, deviceId: "x" }));
	S = applyOp(S, createFolder(S, ROOT_ID, "Фото", "d2", { counter: 2, deviceId: "x" }));
	assert.equal(mountRootCount(project(S)), 2);
	assert.equal(mountRootCount(project(createInitialState())), 0);
	assert.equal(mountRootCount(undefined), null);
});

// Живой прогон 0.0.27: в «Моих файлах» у полученной папки «0 элементов», во вкладке «Мне» — верное число.
test("folderObjectCount: папка-ссылка считает объекты доли, своя папка — своих детей; нет проекции — null", () => {
	let D = createInitialState();
	D = applyOp(D, createFolder(D, ROOT_ID, "a", "n-a", { counter: 1, deviceId: "d" }));
	D = applyOp(D, createFolder(D, ROOT_ID, "b", "n-b", { counter: 2, deviceId: "d" }));
	const shareR = project(D);
	const mounts = [{ mountId: "n-mount", rootId: "r", ownerPubkey: "o" }];
	const liveChildCount = (children, id) => (id === "n-own" ? 3 : 0);
	assert.equal(folderObjectCount("n-mount", new Map(), mounts, new Map([["n-mount", shareR]]), liveChildCount), 2);
	assert.equal(folderObjectCount("n-mount", new Map(), mounts, new Map(), liveChildCount), null, "проекция ещё не загружена");
	assert.equal(folderObjectCount("n-own", new Map(), mounts, new Map(), liveChildCount), 3);
});
