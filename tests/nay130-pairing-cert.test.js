// NAY-130. В код сопряжения попадает сертификат порта 443, не :8443.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { decodePairingCode } from "../src/domain/selfhost/pairing.js";

const script = "install-ugolok.sh";
const LOCAL = "11".repeat(32);
const PUBLIC = "cd68d7f93f6a04d26531224d2367eab6cc03bdbd1d6d1df1a78e68179675a80b";

function encodeLikeAgent(obj) {
	const json = JSON.stringify(obj);
	return Buffer.from(json, "utf8").toString("base64url");
}

function bash(code) {
	return spawnSync("bash", ["-c", code], { encoding: "utf8" });
}

function lib(code) {
	const run = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		${code}
	`);
	assert.equal(run.status, 0, run.stderr || run.stdout);
	return { stdout: run.stdout, stderr: run.stderr };
}

test("из вывода openssl dgst остаётся 64 hex в нижнем регистре", () => {
	const out = lib(`
		ugolok_sha256_hex 'SHA256(stdin)= ${PUBLIC.toUpperCase()}'
	`);
	assert.equal(out.stdout.trim(), PUBLIC);
});

test("в напечатанный код подставляется отпечаток порта 443, поля кода сохраняются", () => {
	const original = encodeLikeAgent({
		host: "example.com",
		port: 443,
		token: "deadbeef".repeat(4),
		fingerprint: LOCAL,
		relay: "wss://relay.example.com",
		blossom: "https://files.example.com",
		push: "https://relay.example.com/push",
	});
	const out = lib(`
		AGENT_DOMAIN=example.com
		UGOLK_PUBLIC_FINGERPRINT='${PUBLIC.toUpperCase()}'
		ugolok_pairing_use_public_cert '${original}'
	`);
	const decoded = decodePairingCode(out.stdout.trim());
	assert.equal(decoded.fingerprint, PUBLIC);
	assert.equal(decoded.host, "example.com");
	assert.equal(decoded.port, 443);
	assert.equal(decoded.token, "deadbeef".repeat(4));
	assert.equal(decoded.relay, "wss://relay.example.com");
	assert.equal(decoded.blossom, "https://files.example.com");
	assert.equal(decoded.push, "https://relay.example.com/push");
	assert.match(out.stderr, /8443/);
});

test("битый отпечаток не подменяет код", () => {
	const original = encodeLikeAgent({
		host: "example.com",
		port: 443,
		token: "abc",
		fingerprint: LOCAL,
	});
	const run = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		AGENT_DOMAIN=example.com
		UGOLK_PUBLIC_FINGERPRINT=not-a-cert
		ugolok_pairing_use_public_cert '${original}'
	`);
	assert.notEqual(run.status, 0);
	assert.match(run.stderr, /443/);
	assert.equal(run.stdout.includes(original), false);
});

test("из журнала берётся последний пейринг-код", () => {
	const out = lib(`
		printf '%s\n' \
			'=== Пейринг-код (первый) ===' \
			'${"old".repeat(20)}' \
			'Relay — эта строка длинная и не является кодом' \
			'=== Пейринг-код (повторный запуск) ===' \
			'${"new".repeat(20)}' \
			| ugolok_pairing_from_text
	`);
	assert.equal(out.stdout.trim(), "new".repeat(20));
});

test("успех говорит, что отпечаток от порта 443", () => {
	const src = readFileSync(script, "utf8");
	assert.match(src, /ugolok_pairing_use_public_cert/);
	assert.match(src, /127\.0\.0\.1:443/);
	const out = lib(`
		ugolok_apply_names example.com
		ugolok_success_text 'abc'
	`);
	assert.match(out.stdout, /порту 443/);
	assert.match(out.stdout, /8443/);
	assert.match(out.stdout, /клиент его не видит/);
});
