// NAY-109. Установщик только записывает публичный ключ того, кто ставит остров.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const script = "agent/install.sh";
const KEY = "ab".repeat(32);

function bash(code) {
	return spawnSync("bash", ["-c", code], { encoding: "utf8" });
}

test("install.sh проходит bash -n и говорит про вход администратора", () => {
	const syntax = spawnSync("bash", ["-n", script], { encoding: "utf8" });
	assert.equal(syntax.status, 0, syntax.stderr);
	const src = readFileSync("install-ugolok.sh", "utf8");
	const wrapper = readFileSync(script, "utf8");
	assert.match(wrapper, /install-ugolok\.sh/);
	assert.match(src, /ADMIN_PUBKEY/);
	assert.match(src, /adminPubkey/);
	assert.match(src, /Канал «Уголок: проблемы и решения» появится, когда этот человек войдёт в приложение/);
	assert.match(src, /Приватный ключ на сервер не записывался/);
});

test("normalize_admin_pubkey принимает только 64 hex", () => {
	const ok = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		normalize_admin_pubkey '  ${KEY.toUpperCase()}  '
	`);
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(ok.stdout, KEY);

	const empty = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		normalize_admin_pubkey '   '
	`);
	assert.equal(empty.status, 0, empty.stderr);
	assert.equal(empty.stdout, "");

	const bad = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		normalize_admin_pubkey 'не ключ' || printf '%s' BAD
	`);
	assert.equal(bad.status, 0, bad.stderr);
	assert.equal(bad.stdout, "BAD");
});

test("write_admin_pubkey пишет поле и сохраняет остальные", () => {
	const dir = mkdtempSync(join(tmpdir(), "nay109-"));
	const file = join(dir, "instance-config.json");
	const quoted = JSON.stringify(file);
	try {
		const created = bash(`
			UGOLK_INSTALL_LIB=1 source ${script}
			write_admin_pubkey ${quoted} ${KEY}
		`);
		assert.equal(created.status, 0, created.stderr);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { adminPubkey: KEY });

		writeFileSync(file, JSON.stringify({ instanceName: "свой", relays: ["wss://relay.example"] }) + "\n");
		const next = "cd".repeat(32);
		const merged = bash(`
			UGOLK_INSTALL_LIB=1 source ${script}
			write_admin_pubkey ${quoted} ${next}
		`);
		assert.equal(merged.status, 0, merged.stderr);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
			instanceName: "свой",
			relays: ["wss://relay.example"],
			adminPubkey: next,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
