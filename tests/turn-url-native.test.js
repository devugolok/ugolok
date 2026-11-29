import { test } from "node:test";
import assert from "node:assert/strict";
import { nativeSafeTurnCredentialsUrl, isNativeOrigin, OFFICIAL_TURN_CREDENTIALS_URL } from "../src/domain/settings/runtime-config.js";

test("isNativeOrigin: Capacitor/Tauri — да, веб и dev-сервер — нет", () => {
	for (const o of ["https://localhost", "capacitor://localhost", "tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]) assert.equal(isNativeOrigin(o), true, o);
	for (const o of ["https://ugolok.tech", "https://test.ugolok.tech", "http://localhost:5173", ""]) assert.equal(isNativeOrigin(o), false, o);
});

test("нативная сборка: относительный turnCredentialsUrl заменяется официальным абсолютным, с предупреждением", () => {
	const warned = [];
	const out = nativeSafeTurnCredentialsUrl("/api/turn-credentials", { origin: "https://localhost", warn: (...a) => warned.push(a) });
	assert.equal(out, OFFICIAL_TURN_CREDENTIALS_URL);
	assert.ok(warned.length <= 1);
});

test("веб: относительный путь остаётся; абсолютный не трогается нигде", () => {
	assert.equal(nativeSafeTurnCredentialsUrl("/api/turn-credentials", { origin: "https://test.ugolok.tech" }), "/api/turn-credentials");
	assert.equal(nativeSafeTurnCredentialsUrl("https://my.island/api/turn-credentials", { origin: "tauri://localhost" }), "https://my.island/api/turn-credentials");
	assert.equal(nativeSafeTurnCredentialsUrl("", { origin: "tauri://localhost" }), "");
});
