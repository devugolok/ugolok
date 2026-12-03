import { test } from "node:test";
import assert from "node:assert/strict";
import { contentSecurityPolicy, injectCspMeta } from "../scripts/csp-meta.mjs";

// Криптографический воркер собирается Vite как ?worker&inline и создаётся из blob:.
// Без blob: в worker-src Chrome молча блокирует воркер, verifyBatch не отвечает
// и синхронизация висит вечно (прод d04918b).
function directive(policy, name) {
	return policy.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${name} `)) || "";
}

test("csp: worker-src разрешает blob: для inline-воркеров", () => {
	const ws = directive(contentSecurityPolicy([]), "worker-src").split(/\s+/);
	assert.ok(ws.includes("'self'"));
	assert.ok(ws.includes("blob:"));
});

test("csp: meta в index.html несёт worker-src с blob:", () => {
	const html = injectCspMeta("<!doctype html><html><head></head><body></body></html>");
	const m = html.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/);
	assert.ok(m, "meta CSP вставлен");
	assert.match(directive(m[1].replaceAll("&quot;", '"'), "worker-src"), /blob:/);
});
