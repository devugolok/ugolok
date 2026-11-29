import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, applyOp, project, liveChildrenOf, walkLiveNodes, ROOT_ID } from "../src/domain/files/tree.js";
import { createFolder, copy } from "../src/domain/files/ops.js";
import { collectNewIds } from "../src/ui/signals/files.js";

function label(n) {
	return { counter: n, deviceId: "device-a" };
}

// Две живые папки, par которых указывают друг на друга. move() такой ход
// отвергает, applyOp — нет: так цикл и появляется из чужого журнала.
function mutualCycle() {
	let S = createInitialState();
	const a = "dir-a";
	const b = "dir-b";
	S = applyOp(S, createFolder(S, ROOT_ID, "A", a, label(1)));
	S = applyOp(S, createFolder(S, a, "B", b, label(2)));
	S = applyOp(S, { type: "setPar", id: a, value: b, label: label(3) });
	return { S, a, b };
}

test("P2: copy на взаимном цикле возвращается и берёт каждый узел один раз", () => {
	const { S, a, b } = mutualCycle();
	assert.ok(liveChildrenOf(S, a).has(b));
	assert.ok(liveChildrenOf(S, b).has(a));
	const newIds = new Map([
		[a, "copy-a"],
		[b, "copy-b"],
	]);
	const ops = copy(S, a, ROOT_ID, newIds, label(4));
	assert.equal(ops.length, 2);
	assert.deepEqual(ops.map((op) => op.id).sort(), ["copy-a", "copy-b"]);
	assert.equal(project(S).nodes.size > 0, true);
});

test("P2: copy на узле, который сам себе ребёнок, возвращает одну операцию", () => {
	let S = createInitialState();
	const a = "dir-self";
	S = applyOp(S, createFolder(S, ROOT_ID, "A", a, label(1)));
	S = applyOp(S, { type: "setPar", id: a, value: a, label: label(2) });
	const ops = copy(S, a, ROOT_ID, new Map([[a, "copy-a"]]), label(3));
	assert.equal(ops.length, 1);
	assert.equal(ops[0].id, "copy-a");
});

test("P2: обход детей корня на цикле конечен и не повторяет id", () => {
	const { S, a, b } = mutualCycle();
	const starts = [...liveChildrenOf(S, a)].map((id) => ({ id, parentId: ROOT_ID }));
	const items = walkLiveNodes(S, starts);
	assert.deepEqual(items.map((item) => item.id).sort(), [a, b].sort());
	assert.equal(new Set(items.map((item) => item.id)).size, items.length);
});

test("P2: предел глубины не спускается дальше заданного", () => {
	let S = createInitialState();
	let parent = ROOT_ID;
	const ids = [];
	for (let i = 0; i < 6; i++) {
		const id = `d${i}`;
		S = applyOp(S, createFolder(S, parent, `N${i}`, id, label(i + 1)));
		ids.push(id);
		parent = id;
	}
	const walked = walkLiveNodes(S, [ids[0]], 2);
	assert.deepEqual(walked.map((item) => item.id), [ids[0], ids[1], ids[2]]);
});

test("P2: collectNewIds на цикле выдаёт по одному новому id и не затирает его", () => {
	const { S, a, b } = mutualCycle();
	const map = collectNewIds(S, a);
	assert.equal(map.size, 2);
	assert.match(map.get(a), /^n-[0-9a-f]{32}$/);
	assert.match(map.get(b), /^n-[0-9a-f]{32}$/);
	assert.notEqual(map.get(a), map.get(b));
});
