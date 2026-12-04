// NAY-128. Self-host Blossom: GET/HEAD файла с диска идёт через Caddy file_server
// и до приложения не доходит. OPTIONS у Blossom уже с CORS, сам GET — нет.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const caddy = readFileSync("agent/compose/Caddyfile", "utf8");

function site(marker, next) {
	const start = caddy.indexOf(marker);
	assert.ok(start >= 0, marker);
	const from = start + marker.length;
	const end = caddy.indexOf(next, from);
	assert.ok(end > from, next);
	return caddy.slice(from, end);
}

const blossom = site("{$BLOSSOM_DOMAIN} {", "{$AGENT_DOMAIN} {");
const relay = site("{$RELAY_DOMAIN} {", "{$BLOSSOM_DOMAIN} {");

test("CORS на ответах Blossom, не только у приложения на OPTIONS", () => {
	const defaults = [
		'header ?Access-Control-Allow-Origin "*"',
		'header ?Access-Control-Allow-Methods "GET, HEAD, PUT, DELETE, OPTIONS"',
		'header ?Access-Control-Allow-Headers "Authorization, Content-Type, X-SHA-256, X-Content-Type, X-Content-Length, Range"',
		'header ?Access-Control-Expose-Headers "Content-Length, Content-Range, Accept-Ranges, X-Reason, X-SHA-256"',
		'header ?Access-Control-Max-Age "600"',
	];
	for (const line of defaults) {
		assert.equal(blossom.includes(line), true, line);
		// Одна табуляция: директива сайта, снаружи handle file_server и reverse_proxy.
		assert.match(blossom, new RegExp(`^\\t${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"), line);
	}
	assert.match(blossom, /method GET HEAD/);
	assert.match(blossom, /file_server/);
	assert.equal(blossom.includes("header Access-Control-Allow-Origin"), false);
	assert.equal(/Access-Control-Allow-Origin/.test(relay), false);
});
