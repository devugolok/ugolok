import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initialHealthState, applyProbeResult, needsQuickRecheck } from "../src/ui/components/service-health-state.js";
import { probeBlossom, blossomHealthUrl, BLOSSOM_PROBE_TIMEOUT_MS } from "../src/core/transport/endpoint-health.js";
import { beginBlossomUpload, isBlossomBusy, _resetBlossomActivityForTests } from "../src/core/transport/blossom-activity.js";

const savedFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = savedFetch;
	_resetBlossomActivityForTests();
});

test("гистерезис: один провал после ok — остаётся ok и просит быструю перепроверку", () => {
	let s = applyProbeResult(initialHealthState(), { ok: true, ms: 120 }, { failThreshold: 2 });
	assert.equal(s.status, "ok");
	s = applyProbeResult(s, { ok: false, ms: null }, { failThreshold: 2 });
	assert.equal(s.status, "ok");
	assert.equal(s.ms, 120);
	assert.equal(needsQuickRecheck(s, { failThreshold: 2 }), true);
	s = applyProbeResult(s, { ok: false }, { failThreshold: 2 });
	assert.equal(s.status, "bad");
	assert.equal(needsQuickRecheck(s, { failThreshold: 2 }), false);
	s = applyProbeResult(s, { ok: true, ms: 90 }, { failThreshold: 2 });
	assert.deepEqual(s, { status: "ok", ms: 90, fails: 0 });
});

test("гистерезис: первый провал до первого ответа — «проверка…», не «недоступен»", () => {
	const s = applyProbeResult(initialHealthState(), null, { failThreshold: 2 });
	assert.equal(s.status, "checking");
});

test("порог 1 (relay/TURN) — прежнее поведение: сразу «недоступен»", () => {
	assert.equal(applyProbeResult(initialHealthState(), { ok: false }, { failThreshold: 1 }).status, "bad");
});

test("pending — «проверка…» и сброс счётчика", () => {
	const s = applyProbeResult({ status: "ok", ms: 5, fails: 1 }, { pending: true }, { failThreshold: 2 });
	assert.deepEqual(s, { status: "checking", ms: null, fails: 0 });
});

test("probeBlossom ходит на /.well-known/health, таймаут по умолчанию 8 с", async () => {
	assert.equal(BLOSSOM_PROBE_TIMEOUT_MS, 8000);
	assert.equal(blossomHealthUrl("https://blossom.ugolok.tech"), "https://blossom.ugolok.tech/.well-known/health");
	assert.equal(blossomHealthUrl("https://b.example/sub/"), "https://b.example/sub/.well-known/health");
	let seen;
	globalThis.fetch = async (url) => {
		seen = url;
		return new Response("", { status: 200 });
	};
	const r = await probeBlossom("https://blossom.ugolok.tech/");
	assert.equal(r.ok, true);
	assert.equal(seen, "https://blossom.ugolok.tech/.well-known/health");
});

test("blossom-activity: заливка помечает Blossom занятым, конец снимает (идемпотентно)", () => {
	assert.equal(isBlossomBusy(), false);
	const end = beginBlossomUpload();
	assert.equal(isBlossomBusy(), true);
	end();
	end();
	assert.equal(isBlossomBusy(), false);
});

test("панель статуса: Blossom с порогом 2 и паузой пробы во время передачи", () => {
	const src = (readFileSync(new URL("../src/ui/signals/service-health.js", import.meta.url), "utf8") + readFileSync(new URL("../src/ui/signals/service-health-core.js", import.meta.url), "utf8"));
	assert.match(src, /startHealthRunner\("blossom".*failThreshold: DEFAULT_FAIL_THRESHOLD, isBusy: isBlossomBusy/);
	assert.match(src, /shouldProbe\(current, \{ busy: Boolean\(options\.isBusy\?\.\(\)\) \}\)/);
});

test("автомат здоровья сервиса: таблица проходит проверку (достижимость, тупики, все события)", async () => {
	const { HEALTH_MACHINE } = await import("../src/ui/components/service-health-state.js");
	const { checkMachine } = await import("../src/core/fsm/check.js");
	assert.deepEqual(checkMachine(HEALTH_MACHINE), []);
});

test("проба во время передачи: у «ok» пропускается, у «проверка…» и «недоступен» — идёт", async () => {
	const { shouldProbe } = await import("../src/ui/components/service-health-state.js");
	assert.equal(shouldProbe({ status: "ok", ms: 1, fails: 0 }, { busy: true }), false);
	assert.equal(shouldProbe({ status: "checking", ms: null, fails: 0 }, { busy: true }), true);
	assert.equal(shouldProbe({ status: "bad", ms: null, fails: 2 }, { busy: true }), true);
	assert.equal(shouldProbe({ status: "ok", ms: 1, fails: 0 }, { busy: false }), true);
});
