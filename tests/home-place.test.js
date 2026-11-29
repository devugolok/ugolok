import { test } from "node:test";
import assert from "node:assert/strict";
import { HOME_PLACES, effectiveHomeKind, isHomePlace, normalizeHomePlace, placeForHome } from "../src/domain/settings/home-place.js";

test("домашняя: журнал и мусор становятся чатами, известные значения живы", () => {
	assert.equal(normalizeHomePlace(undefined), "chat");
	assert.equal(normalizeHomePlace("journal"), "chat");
	assert.equal(normalizeHomePlace("people"), "chat");
	for (const kind of HOME_PLACES) assert.equal(normalizeHomePlace(kind), kind);
	assert.deepEqual(placeForHome("chat"), { kind: "chat" });
	assert.deepEqual(placeForHome("storage"), { kind: "storage" });
});

test("пустые подписки возвращают в чаты, свои каналы и файлы — нет", () => {
	assert.equal(effectiveHomeKind("subscriptions", { subscriptionsEmpty: true }), "chat");
	assert.equal(effectiveHomeKind("subscriptions", { subscriptionsEmpty: false }), "subscriptions");
	assert.equal(effectiveHomeKind("channels", { subscriptionsEmpty: true }), "channels");
	assert.equal(effectiveHomeKind("storage"), "storage");
});

test("корень: список чатов без id, открытый чат и открытый канал — не корень", () => {
	assert.equal(isHomePlace({ kind: "chat" }, "chat"), true);
	assert.equal(isHomePlace({ kind: "chat", id: "pk" }, "chat"), false);
	assert.equal(isHomePlace({ kind: "channels" }, "channels"), true);
	assert.equal(isHomePlace({ kind: "channel", id: "c" }, "channels"), false);
	assert.equal(isHomePlace({ kind: "storage" }, "storage"), true);
	assert.equal(isHomePlace({ kind: "journal" }, "chat"), false);
});
