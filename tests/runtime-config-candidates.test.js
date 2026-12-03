// relayCandidates из config.json: разбор, очистка мусора, источник для реестра адресов.
import test from "node:test";
import assert from "node:assert/strict";
import { validateRuntimeConfig, resetRuntimeConfig } from "../src/domain/settings/runtime-config.js";
import { candidatesFromConfig } from "../src/domain/settings/endpoint-source.js";
import { connectWaitMs, transportUrlFor, endpointRegistry, setCandidateSource } from "../src/core/transport/endpoint-candidates.js";

test("validateRuntimeConfig: relayCandidates очищается, канонический адрес всегда первый", () => {
	const out = validateRuntimeConfig({
		relays: ["wss://relay.example.test"],
		relayCandidates: {
			"wss://Relay.Example.test/": ["wss://relay.example.test:8443", "https://bad.example.test", "wss://relay.example.test:8443", "wss://user:pw@x.example.test"],
			"wss://solo.example.test": ["wss://solo.example.test"],
			"not a url": ["wss://a.example.test"],
		},
	});
	assert.deepEqual(out.relayCandidates, {
		"wss://relay.example.test": ["wss://relay.example.test", "wss://relay.example.test:8443"],
	});
});

test("validateRuntimeConfig: без relayCandidates или с мусором — поля нет", () => {
	assert.equal("relayCandidates" in validateRuntimeConfig({ relays: ["wss://a.example.test"] }), false);
	assert.equal("relayCandidates" in validateRuntimeConfig({ relayCandidates: "x" }), false);
	assert.equal("relayCandidates" in validateRuntimeConfig({ relayCandidates: { "wss://a.example.test": "wss://b.example.test" } }), false);
});

test("candidatesFromConfig: пусто, пока config.json не загружен", () => {
	resetRuntimeConfig();
	assert.equal(candidatesFromConfig("wss://relay.example.test"), null);
});

test("connectWaitMs/transportUrlFor: без кандидатов — как раньше", () => {
	setCandidateSource(() => null);
	assert.equal(connectWaitMs("wss://relay.example.test"), 8000);
	assert.equal(connectWaitMs(["wss://a.example.test", "wss://b.example.test"]), 8000);
	assert.equal(transportUrlFor("wss://relay.example.test"), "wss://relay.example.test");
});

test("connectWaitMs/transportUrlFor: с кандидатами — ждём дольше и пробуем рабочий адрес", () => {
	const key = "wss://relay.example.test";
	setCandidateSource((k) => (k === key ? [key, "wss://relay.example.test:8443"] : null));
	try {
		assert.equal(connectWaitMs(key), 14000);
		assert.equal(transportUrlFor(key), key);
		const sel = endpointRegistry.selectorFor(key);
		sel.reportOk("wss://relay.example.test:8443", 50);
		assert.equal(transportUrlFor(key), "wss://relay.example.test:8443");
	} finally {
		setCandidateSource(null);
		endpointRegistry.resetMemory();
	}
});
