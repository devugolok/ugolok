import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Исполняем настоящий service-worker.js в песочнице и дёргаем его fetch-обработчик.
function loadWorker() {
	const handlers = {};
	const sandbox = {
		self: { location: { origin: "https://ugolok.tech" }, addEventListener: (t, fn) => (handlers[t] = fn), clients: {}, skipWaiting() {} },
		caches: { match: async () => undefined, open: async () => ({}), keys: async () => [], delete: async () => true },
		fetch: async () => { throw new Error("offline"); },
		console, URL, Response, Request, Headers, setTimeout, clearTimeout, AbortController, TextEncoder, TextDecoder, Promise,
	};
	sandbox.globalThis = sandbox;
	vm.runInNewContext(readFileSync(new URL("../service-worker.js", import.meta.url), "utf8"), sandbox);
	return handlers.fetch;
}

function dispatch(handler, url) {
	let responded = false;
	handler({ request: { method: "GET", url, headers: new Headers() }, respondWith: () => (responded = true), waitUntil() {} });
	return responded;
}

test("SW не перехватывает /config.json и /config.signed.json (ни кэша, ни index.html при ошибке сети)", () => {
	const h = loadWorker();
	assert.equal(typeof h, "function");
	assert.equal(dispatch(h, "https://ugolok.tech/config.signed.json"), false);
	assert.equal(dispatch(h, "https://ugolok.tech/config.json"), false);
	assert.equal(dispatch(h, "https://ugolok.tech/sub/config.signed.json"), false);
});

test("обычная статика того же origin по-прежнему идёт через SW (cache-first)", () => {
	const h = loadWorker();
	assert.equal(dispatch(h, "https://ugolok.tech/index.html"), true);
	assert.equal(dispatch(h, "https://ugolok.tech/myconfig.json.bak"), true);
});
