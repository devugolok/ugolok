import { test } from "node:test";
import assert from "node:assert/strict";
import { measureRelay } from "../src/ui/signals/relay-measure.js";

// Живой прогон 0.0.27 (прод): кнопка «Замерить снова» висела на «Замеряю…». Замер обязан закончиться всегда.
test("measureRelay: ответ — число, отказ — null, зависшая проба — null по жёсткому сроку", async () => {
	assert.deepEqual(await measureRelay("wss://a", { probe: async () => ({ ok: true, ms: 77 }) }), { url: "wss://a", latencyMs: 77 });
	assert.deepEqual(await measureRelay("wss://a", { probe: async () => ({ ok: false, ms: null }) }), { url: "wss://a", latencyMs: null });
	assert.deepEqual(await measureRelay("wss://a", { probe: () => { throw new Error("boom"); } }), { url: "wss://a", latencyMs: null });
	const t0 = Date.now();
	const hung = await measureRelay("wss://a", { probe: () => new Promise(() => {}), timeoutMs: 30 });
	assert.deepEqual(hung, { url: "wss://a", latencyMs: null });
	assert.ok(Date.now() - t0 < 3000, "срок = таймаут пробы + 1 с запаса");
});

test("measureRelay: таймаут передаётся в общую пробу", async () => {
	let seen;
	await measureRelay("wss://a", { probe: async (_u, o) => ((seen = o.timeoutMs), { ok: true, ms: 1 }), timeoutMs: 1234 });
	assert.equal(seen, 1234);
});
