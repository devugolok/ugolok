// NAY-120. Один установщик: команда с доменом и IP и скачанный скрипт.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const script = "install-ugolok.sh";

function bash(code) {
	return spawnSync("bash", ["-c", code], { encoding: "utf8" });
}

function lib(code) {
	const run = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		${code}
	`);
	assert.equal(run.status, 0, run.stderr || run.stdout);
	return run.stdout;
}

test("скрипт и обёртка проходят bash -n", () => {
	for (const file of [script, "agent/install.sh"]) {
		const syntax = spawnSync("bash", ["-n", file], { encoding: "utf8" });
		assert.equal(syntax.status, 0, file + " " + syntax.stderr);
	}
	const src = readFileSync(script, "utf8");
	assert.equal(src.includes("hoytech/strfry"), false);
	assert.equal(src.includes("make -j"), false);
	assert.match(src, /--public-port=443/);
	assert.match(src, /curl -fsSL https:\/\/raw\.githubusercontent\.com\/devugolok\/ugolok\/dev\/install-ugolok\.sh \| sudo bash -s -- --domain example\.com --ip 203\.0\.113\.10/);
	assert.match(src, /Если спросит пароль — это sudo на сервере, не пароль Уголка/);
	assert.match(readFileSync("agent/install.sh", "utf8"), /install-ugolok\.sh/);
});

test("compose не публикует тысячи UDP и берёт публичные образы", () => {
	const compose = readFileSync("agent/compose/docker-compose.yml", "utf8");
	assert.equal(compose.includes("49152-65535:49152-65535"), false);
	assert.match(compose, /network_mode:\s*host/);
	assert.match(compose, /ghcr\.io\/devugolok\/ugolok-relay:1\.0\.0/);
	assert.match(compose, /ghcr\.io\/devugolok\/ugolok-blossom:1\.2\.1/);
	assert.match(compose, /chown", "-R", "1000:1000"/);
	assert.equal(compose.includes("git.ugolok.tech"), false);
	const caddy = readFileSync("agent/compose/Caddyfile", "utf8");
	assert.match(caddy, /\{\$AGENT_DOMAIN\}/);
	assert.match(caddy, /host\.docker\.internal:8443/);
});

test("домен под ugolok.tech и голый IP не принимаются", () => {
	const out = lib(`
		ugolok_domain_problem 'isle.ugolok.tech'
		echo ---
		ugolok_domain_problem '203.0.113.10'
		echo ---
		ugolok_domain_problem 'https://example.com'
		echo ---
		ugolok_domain_problem 'example.com'
	`);
	const [zone, ip, scheme, ok] = out.trim().split("---").map((s) => s.trim());
	assert.match(zone, /ugolok\.tech/);
	assert.match(ip, /Голый IP/);
	assert.match(ip, /Failed to fetch/);
	assert.match(scheme, /https:\/\//);
	assert.equal(ok, "");
});

test("имена сообщений и файлов выводятся из домена", () => {
	const out = lib(`
		ugolok_apply_names 'Example.COM'
		printf '%s %s %s\n' "$AGENT_DOMAIN" "$RELAY_DOMAIN" "$BLOSSOM_DOMAIN"
	`);
	assert.equal(out.trim(), "example.com relay.example.com files.example.com");
});

test("явное имя файлов не затирается, совпадение имён объясняется", () => {
	const kept = lib(`
		BLOSSOM_DOMAIN='cdn.example.com'
		ugolok_apply_names 'example.com'
		printf '%s %s\n' "$RELAY_DOMAIN" "$BLOSSOM_DOMAIN"
	`);
	assert.equal(kept.trim(), "relay.example.com cdn.example.com");
	const clash = lib(`
		RELAY_DOMAIN='example.com'
		ugolok_apply_names 'example.com'
		ugolok_names_problem
	`);
	assert.match(clash, /должны отличаться/);
});

test("локальный IP не годится как адрес VPS", () => {
	const out = lib(`
		ugolok_public_ip_problem '10.1.2.3'
		echo ---
		ugolok_public_ip_problem '203.0.113.10'
	`);
	const [bad, ok] = out.trim().split("---").map((s) => s.trim());
	assert.match(bad, /не публичный/);
	assert.equal(ok, "");
});

test("DNS не совпал — текст про A-записи и стоп до сертификата", () => {
	const run = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		UGOLK_DNS_MAP='example.com=198.51.100.9 relay.example.com=203.0.113.10'
		ugolok_apply_names example.com
		if ugolok_check_dns 203.0.113.10; then echo STATUS:ok; else echo STATUS:stop; fi
	`);
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /STATUS:stop/);
	assert.match(run.stdout, /example\.com    A    203\.0\.113\.10/);
	assert.match(run.stdout, /relay\.example\.com    A    203\.0\.113\.10/);
	assert.match(run.stdout, /files\.example\.com    A    203\.0\.113\.10/);
	assert.match(run.stdout, /остановил до запроса сертификата/);
	assert.match(run.stdout, /записи нет/);
});

test("DNS совпал — проверка молчит", () => {
	const run = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		UGOLK_DNS_MAP='example.com=203.0.113.10 relay.example.com=203.0.113.10 files.example.com=203.0.113.10'
		ugolok_apply_names example.com
		if ugolok_check_dns 203.0.113.10; then echo STATUS:ok; else echo STATUS:stop; fi
	`);
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /STATUS:ok/);
	assert.equal(run.stdout.includes("A    "), false);
});

test("без домена и IP и без терминала печатается одна команда", () => {
	const run = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		ugolok_collect_inputs
	`);
	assert.notEqual(run.status, 0);
	assert.match(run.stderr, /--domain example\.com --ip 203\.0\.113\.10/);
	assert.match(run.stderr, /Нужны домен и публичный IP/);
});

test("экран успеха объясняет код, 404 и адреса", () => {
	const out = lib(`
		ugolok_apply_names example.com
		ugolok_success_text 'abc'
	`);
	assert.match(out, /Пейринг-код/);
	assert.match(out, /^abc$/m);
	assert.match(out, /Свой сервер/);
	assert.match(out, /404/);
	assert.match(out, /wss:\/\/relay\.example\.com/);
	assert.match(out, /https:\/\/files\.example\.com/);
	assert.match(out, /8443/);
});
