import { test } from "node:test";
import assert from "node:assert/strict";
import { filesShortcut } from "../src/ui/screens/files/files-shortcuts.js";

// Клавиши экрана «Файлы» — то же поведение, что было внутри index.jsx до разбиения.
const ev = (key, mods = {}, target = { tagName: "BODY" }) => ({ key, target, ctrlKey: false, metaKey: false, ...mods });
const ctx = { selectedCount: 2, hasClipboard: true, active: true };

test("Ctrl/Cmd+C/X/V/Z, Delete/Backspace, F2", () => {
	assert.equal(filesShortcut(ev("c", { ctrlKey: true }), ctx), "copy");
	assert.equal(filesShortcut(ev("C", { metaKey: true }), ctx), "copy");
	assert.equal(filesShortcut(ev("x", { ctrlKey: true }), ctx), "cut");
	assert.equal(filesShortcut(ev("v", { metaKey: true }), ctx), "paste");
	assert.equal(filesShortcut(ev("z", { ctrlKey: true }), ctx), "undo");
	assert.equal(filesShortcut(ev("Delete"), ctx), "delete");
	assert.equal(filesShortcut(ev("Backspace"), ctx), "delete");
	assert.equal(filesShortcut(ev("F2"), { ...ctx, selectedCount: 1 }), "rename");
});

test("без выделения / пустой буфер — ничего; F2 только для одного", () => {
	const none = { ...ctx, selectedCount: 0, hasClipboard: false };
	for (const e of [ev("c", { ctrlKey: true }), ev("x", { ctrlKey: true }), ev("v", { ctrlKey: true }), ev("Delete"), ev("F2")]) assert.equal(filesShortcut(e, none), null);
	assert.equal(filesShortcut(ev("F2"), ctx), null);
	assert.equal(filesShortcut(ev("z", { ctrlKey: true }), none), "undo");
});

test("набор текста в поле и «Общие»/Корзина — клавиши не перехватываются", () => {
	assert.equal(filesShortcut(ev("c", { ctrlKey: true }, { tagName: "INPUT" }), ctx), null);
	assert.equal(filesShortcut(ev("Backspace", {}, { tagName: "TEXTAREA" }), ctx), null);
	assert.equal(filesShortcut(ev("Delete", {}, { tagName: "DIV", isContentEditable: true }), ctx), null);
	assert.equal(filesShortcut(ev("Delete"), { ...ctx, active: false }), null);
	assert.equal(filesShortcut(ev("a", { ctrlKey: true }), ctx), null);
});
