import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, project, ROOT_ID, TRASH_ID, LOST_FOUND_ID } from "../src/domain/files/tree.js";
import { visibleFolderEntries, systemNodeName } from "../src/ui/signals/files.js";

test("корень «Файлов»: пустой lost+found скрыт, корзина — с именем по локали", () => {
	const R = project(createInitialState());
	const ids = visibleFolderEntries(R, ROOT_ID).map((e) => e.id);
	assert.ok(!ids.includes(LOST_FOUND_ID));
	assert.ok(ids.includes(TRASH_ID));
	assert.notEqual(systemNodeName(TRASH_ID, "Корзина"), undefined);
	assert.equal(systemNodeName("n1", "doc.txt"), "doc.txt");
});

test("непустой lost+found показывается под локализованным именем", () => {
	const R = project(createInitialState());
	R.children.set(LOST_FOUND_ID, ["orphan"]);
	R.nodes.set("orphan", { parent: LOST_FOUND_ID, displayName: "x.txt", kind: "file" });
	const lf = visibleFolderEntries(R, ROOT_ID).find((e) => e.id === LOST_FOUND_ID);
	assert.ok(lf);
	assert.notEqual(lf.displayName, "lost+found");
});
