// NAY-139. write-policy стартует от пользователя strfry. Каталог drwx------ root
// Node 18 показывает как MODULE_NOT_FOUND, хотя файл в образе/монтировании есть.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = join(import.meta.dirname, "..");

function mode(path) {
	return statSync(path).mode & 0o777;
}

function copyPolicy(dst, conf) {
	const script = [
		"set -euo pipefail",
		"umask 077",
		"export UGOLK_PUSH_SETUP_LIB=1",
		"source agent/compose/setup-push.sh",
		"copy_policy \"$1\" \"$2\" \"$3\"",
	].join("\n");
	return spawnSync("bash", ["-c", script, "copy-policy", ROOT, dst, conf], {
		cwd: ROOT,
		encoding: "utf8",
	});
}

const EVENT = JSON.stringify({
	type: "new",
	event: { id: "e".repeat(64), pubkey: "a".repeat(64), kind: 1, content: "" },
	sourceType: "IP4",
	sourceInfo: "203.0.113.1",
});

test("copy_policy при umask 077 открывает каталог плагина для strfry и повторно чинит 700", () => {
	const dir = mkdtempSync(join(tmpdir(), "nay139-"));
	const dst = join(dir, "policy");
	const conf = join(dir, "policy-conf");
	const pluginDir = join(dst, "server/strfry");
	try {
		const first = copyPolicy(dst, conf);
		assert.equal(first.status, 0, first.stderr);
		assert.equal(mode(pluginDir), 0o755);
		assert.equal(mode(join(dst, "src/domain/discovery")), 0o755);
		assert.equal(mode(dst), 0o755);
		assert.equal(mode(conf), 0o755);
		assert.equal(mode(join(pluginDir, "whitelist-plugin.mjs")), 0o644);
		assert.equal(mode(join(dst, "package.json")), 0o644);
		assert.equal(mode(join(conf, "whitelist.json")), 0o644);
		assert.equal(mode(join(conf, "peers.json")), 0o644);
		assert.equal(mode(join(conf, "policy.json")), 0o644);
		assert.equal(readFileSync(join(conf, "whitelist.json"), "utf8").trim(), '["*"]');

		chmodSync(pluginDir, 0o700);
		chmodSync(join(conf, "whitelist.json"), 0o600);
		const again = copyPolicy(dst, conf);
		assert.equal(again.status, 0, again.stderr);
		assert.equal(mode(pluginDir), 0o755);
		assert.equal(mode(join(conf, "whitelist.json")), 0o644);

		const plugin = join(pluginDir, "whitelist-plugin.mjs");
		const ok = spawnSync("node", [plugin], {
			input: `${EVENT}\n`,
			cwd: dir,
			env: { ...process.env, POLICY_CONF_DIR: conf },
			encoding: "utf8",
			timeout: 5000,
		});
		assert.equal(ok.status, 0, ok.stderr);
		assert.match(ok.stdout, /"action":"accept"/);

		chmodSync(pluginDir, 0o000);
		const blocked = spawnSync("node", [plugin], {
			input: `${EVENT}\n`,
			cwd: dir,
			env: { ...process.env, POLICY_CONF_DIR: conf },
			encoding: "utf8",
			timeout: 5000,
		});
		assert.notEqual(blocked.status, 0);
		assert.match(`${blocked.stderr}\n${blocked.stdout}`, /MODULE_NOT_FOUND|EACCES/);
	} finally {
		try {
			chmodSync(pluginDir, 0o755);
		} catch {
			// каталог не создался — чистить нечего
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("deploy-env.sh открывает каталог политики для пользователя strfry", () => {
	const deploy = readFileSync(join(ROOT, "scripts/deploy-env.sh"), "utf8");
	assert.match(deploy, /chmod 755 "\$POLICY_DST"/);
	assert.match(deploy, /chmod 644 "\$POLICY_DST\/package\.json"/);
});
