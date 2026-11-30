import { test } from "node:test";
import assert from "node:assert/strict";
import { DESKTOP_SHELL_MQ, isRootPlace, isNestedConversation, isListPlace, hidesBottomNav, nextChromeHidden } from "../src/ui/signals/shell-layout.js";

test("DESKTOP_SHELL_MQ: 80em или планшет в альбоме", () => {
	assert.match(DESKTOP_SHELL_MQ, /min-width: 80em/);
	assert.match(DESKTOP_SHELL_MQ, /min-width: 64em/);
	assert.match(DESKTOP_SHELL_MQ, /orientation: landscape/);
});

test("isRootPlace: только список чатов", () => {
	assert.equal(isRootPlace({ kind: "chat" }), true);
	assert.equal(isRootPlace({ kind: "chat", id: "pk" }), false);
	assert.equal(isRootPlace({ kind: "journal" }), false);
});

test("isNestedConversation: открытый чат или канал", () => {
	assert.equal(isNestedConversation({ kind: "chat", id: "pk" }), true);
	assert.equal(isNestedConversation({ kind: "channel", id: "c1" }), true);
	assert.equal(isNestedConversation({ kind: "chat" }), false);
	assert.equal(isNestedConversation({ kind: "channels" }), false);
});

test("isListPlace: всё, кроме открытого разговора", () => {
	assert.equal(isListPlace({ kind: "people" }), true);
	assert.equal(isListPlace({ kind: "chat", id: "pk" }), false);
});

test("hidesBottomNav: чат и запись без вкладок, канал и списки с вкладками", () => {
	assert.equal(hidesBottomNav({ kind: "chat", id: "pk" }), true);
	assert.equal(hidesBottomNav({ kind: "channel", id: "c1", postId: "p1" }), true);
	assert.equal(hidesBottomNav({ kind: "channel", id: "c1", postId: "p1", subTab: "chat" }), false);
	assert.equal(hidesBottomNav({ kind: "channel", id: "c1" }), false);
	assert.equal(hidesBottomNav({ kind: "channels" }), false);
	assert.equal(hidesBottomNav({ kind: "chat" }), false);
	assert.equal(hidesBottomNav({ kind: "people" }), false);
});

test("nextChromeHidden: не прячет при reduced motion, клавиатуре и разговоре", () => {
	const base = { hidden: false, reducedMotion: false, keyboardOpen: false, listView: true, scrollTop: 40, deltaY: 20 };
	assert.equal(nextChromeHidden(base), true);
	assert.equal(nextChromeHidden({ ...base, reducedMotion: true }), false);
	assert.equal(nextChromeHidden({ ...base, keyboardOpen: true }), false);
	assert.equal(nextChromeHidden({ ...base, listView: false }), false);
	assert.equal(nextChromeHidden({ ...base, scrollTop: 0 }), false);
});

test("nextChromeHidden: небольшой обратный скролл возвращает шапку", () => {
	const hidden = { hidden: true, reducedMotion: false, keyboardOpen: false, listView: true, scrollTop: 80, deltaY: -20 };
	assert.equal(nextChromeHidden(hidden), false);
	assert.equal(nextChromeHidden({ ...hidden, deltaY: -4 }), true);
});
