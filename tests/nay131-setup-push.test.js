// NAY-131. ntfy 2.28 отклоняет `ntfy access` у admin («access control
// entries have no effect»). Под set -e setup-push.sh не должен умирать
// до записи токена: пользователь обычный, write-only, токен в env.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("setup-push.sh не создаёт admin и записывает токен, даже если access у admin падает", () => {
	const syntax = spawnSync("bash", ["-n", "agent/compose/setup-push.sh"], { encoding: "utf8" });
	assert.equal(syntax.status, 0, syntax.stderr);

	const dir = mkdtempSync(join(tmpdir(), "nay131-"));
	const bin = join(dir, "bin");
	const compose = join(dir, "compose");
	const log = join(dir, "docker.log");
	mkdirSync(bin);
	mkdirSync(compose);
	// Как ntfy 2.28: access у admin — ненулевой код. После change-role user
	// та же команда проходит.
	const stub = `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$*" in
  *"token add"*)
    echo "token tk_nay131token created for user push-bridge, never expires"
    exit 0
    ;;
  *"ntfy access"*"write-only"*)
    if grep -q -- '--role=admin' ${JSON.stringify(log)} && ! grep -q 'change-role push-bridge user' ${JSON.stringify(log)}; then
      echo "user push-bridge is an admin user, access control entries have no effect" >&2
      exit 1
    fi
    exit 0
    ;;
esac
exit 0
`;
	writeFileSync(join(bin, "docker"), stub);
	chmodSync(join(bin, "docker"), 0o755);
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		COMPOSE_DIR: compose,
		UGOLK_ROOT: process.cwd(),
		RELAY_DOMAIN: "relay.example.com",
		BLOSSOM_DOMAIN: "files.example.com",
	};
	const run = spawnSync("bash", ["agent/compose/setup-push.sh"], { encoding: "utf8", env });
	assert.equal(run.status, 0, run.stderr + run.stdout);
	const bridge = readFileSync(join(compose, "push-bridge.env"), "utf8");
	assert.match(bridge, /^PUSH_NTFY_TOKEN=tk_nay131token$/m);
	const calls = readFileSync(log, "utf8");
	assert.match(calls, /user add --role=user --ignore-exists push-bridge/);
	assert.equal(calls.includes("--role=admin"), false);
	const demote = calls.indexOf("change-role push-bridge user");
	const access = calls.indexOf("ntfy access");
	assert.ok(demote >= 0, calls);
	assert.ok(access > demote, calls);
	assert.match(calls, /ntfy access push-bridge '\*' write-only|ntfy access push-bridge \* write-only/);
	rmSync(dir, { recursive: true, force: true });
});
