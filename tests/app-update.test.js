import { test } from "node:test";
import assert from "node:assert/strict";
import { IDLE_UPDATE_STATE, reduceUpdateState, updatePercent, buildLabel, isSameBuild, shouldShowUpdateBanner } from "../src/domain/app-update.js";

test("reduceUpdateState: start -> progress -> ready, версия и хеш новой сборки сохраняются", () => {
	let s = reduceUpdateState(IDLE_UPDATE_STATE, { type: "sw-update:start", version: "0.0.13", hash: "def5678abc", total: 1000 });
	assert.deepEqual(s, { phase: "downloading", loaded: 0, total: 1000, newVersion: "0.0.13", newHash: "def5678abc" });
	s = reduceUpdateState(s, { type: "sw-update:progress", loaded: 400, total: 1000 });
	assert.equal(s.phase, "downloading");
	assert.equal(s.loaded, 400);
	assert.equal(s.newVersion, "0.0.13");
	s = reduceUpdateState(s, { type: "sw-update:ready", version: "0.0.13", hash: "def5678abc" });
	assert.equal(s.phase, "ready");
	assert.equal(s.loaded, 1000);
});

test("reduceUpdateState: progress без start и после ready не откатывает «готово»; мусор игнорируется", () => {
	const s = reduceUpdateState(IDLE_UPDATE_STATE, { type: "sw-update:progress", loaded: 10, total: 100 });
	assert.equal(s.phase, "downloading");
	const ready = reduceUpdateState(s, { type: "sw-update:ready" });
	assert.equal(reduceUpdateState(ready, { type: "sw-update:progress", loaded: 5, total: 100 }).phase, "ready");
	assert.equal(reduceUpdateState(ready, { type: "other" }), ready);
	assert.equal(reduceUpdateState(ready, null), ready);
	assert.equal(reduceUpdateState(undefined, { type: "sw-update:start", total: -5 }).total, 0);
});

test("updatePercent: известный размер — процент (до 99 пока качается), неизвестный — null", () => {
	assert.equal(updatePercent({ phase: "downloading", loaded: 500, total: 1000 }), 50);
	assert.equal(updatePercent({ phase: "downloading", loaded: 1000, total: 1000 }), 99, "100% только вместе с «готово»");
	assert.equal(updatePercent({ phase: "downloading", loaded: 5000, total: 1000 }), 99);
	assert.equal(updatePercent({ phase: "ready", loaded: 1000, total: 1000 }), 100);
	assert.equal(updatePercent({ phase: "downloading", loaded: 500, total: 0 }), null);
	assert.equal(updatePercent({ phase: "ready", loaded: 0, total: 0 }), 100);
});

test("buildLabel: версия и короткий хеш; dev-значения и пустое не печатаем", () => {
	assert.equal(buildLabel("0.0.12", "a1b2c3d4e5f6"), "0.0.12 (a1b2c3d)");
	assert.equal(buildLabel("0.0.12", "dev"), "0.0.12");
	assert.equal(buildLabel("0.0.0-dev", "a1b2c3d4"), "a1b2c3d");
	assert.equal(buildLabel(undefined, undefined), "");
});

// Живой прогон 0.0.27 (прод): «Обновление готово, 0.0.27 (5b0bc5a) → 0.0.27 (5b0bc5a)».
test("isSameBuild: та же версия и сборка — да; другая версия/хеш или неизвестная часть — нет", () => {
	assert.equal(isSameBuild("0.0.27", "5b0bc5a1234", "0.0.27", "5b0bc5a"), true, "хеш сравнивается по 7 знакам, как в метке");
	assert.equal(isSameBuild("0.0.28", "5b0bc5a", "0.0.27", "5b0bc5a"), false);
	assert.equal(isSameBuild("0.0.27", "abcdef0", "0.0.27", "5b0bc5a"), false);
	assert.equal(isSameBuild(null, null, "0.0.27", "5b0bc5a"), false, "воркер без версии — не знаем, значит не та же");
	assert.equal(isSameBuild("0.0.27", null, "0.0.27", "5b0bc5a"), false);
	assert.equal(isSameBuild("0.0.0-dev", "dev", "0.0.0-dev", "dev"), false, "dev-сборка без меток");
});

test("shouldShowUpdateBanner: та же сборка — ни «скачиваю», ни «готово»; другая — показываем", () => {
	const same = { phase: "ready", loaded: 1, total: 1, newVersion: "0.0.27", newHash: "5b0bc5a" };
	assert.equal(shouldShowUpdateBanner(same, true, "0.0.27", "5b0bc5a"), false);
	assert.equal(shouldShowUpdateBanner({ ...same, phase: "downloading" }, false, "0.0.27", "5b0bc5a"), false);
	assert.equal(shouldShowUpdateBanner({ ...same, newVersion: "0.0.28", newHash: "1234567" }, false, "0.0.27", "5b0bc5a"), true);
	assert.equal(shouldShowUpdateBanner(IDLE_UPDATE_STATE, false, "0.0.27", "5b0bc5a"), false, "ничего не происходит");
	assert.equal(shouldShowUpdateBanner(IDLE_UPDATE_STATE, true, "0.0.27", "5b0bc5a"), true, "controllerchange без сведений о версии — показываем, как раньше");
});
