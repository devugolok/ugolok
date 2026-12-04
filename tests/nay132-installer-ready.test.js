// NAY-132. «Готово» только после прослушивания нового процесса.
// Повторный запуск без HOME (systemd-run) не роняет go build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const script = "install-ugolok.sh";

function bash(code, env) {
	return spawnSync("bash", ["-c", code], { encoding: "utf8", env: { ...process.env, ...env } });
}

function lib(code) {
	const run = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		${code}
	`);
	assert.equal(run.status, 0, run.stderr || run.stdout);
	return run.stdout;
}

test("готовность требует этот запуск, строку журнала и открытый порт", () => {
	const out = lib(`
		journal=$'старое\\nагент слушает :8443 (host=example.com)'
		if ugolok_listen_ready new-id "$journal" 1; then echo line-and-port; else echo no1; fi
		if ugolok_listen_ready '' "$journal" 1; then echo empty-inv; else echo no2; fi
		if ugolok_listen_ready new-id "$journal" 0; then echo port-closed; else echo no3; fi
		if ugolok_listen_ready new-id 'поднимаю контейнеры' 1; then echo no-line; else echo no4; fi
	`);
	assert.match(out, /^line-and-port$/m);
	assert.match(out, /^no2$/m);
	assert.match(out, /^no3$/m);
	assert.match(out, /^no4$/m);
	assert.equal(out.includes("empty-inv"), false);
	assert.equal(out.includes("port-closed"), false);
	assert.equal(out.includes("no-line"), false);
});

test("старая строка журнала не даёт «Готово», пока новый процесс не слушает", () => {
	const dir = mkdtempSync(join(tmpdir(), "nay132-"));
	const args = join(dir, "args");
	const run = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		UGOLK_WAIT_SLEEP=0
		ugolok_systemctl() {
			if [ "$1" = "is-active" ]; then return 0; fi
			if [ "$1" = "show" ]; then printf '%s\\n' "new-id"; return 0; fi
			return 0
		}
		ugolok_journalctl() {
			printf '%s\\n' "$*" >> ${JSON.stringify(args)}
			if printf '%s' "$*" | grep -q '_SYSTEMD_INVOCATION_ID=new-id'; then
				printf '%s\\n' "поднимаю контейнеры"
				return 0
			fi
			printf '%s\\n' "агент слушает :8443 (host=example.com)"
		}
		ugolok_port_is_open() { return 1; }
		if ugolok_wait_listen; then echo STATUS:ready; else echo STATUS:wait; fi
	`);
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /STATUS:wait/);
	assert.equal(run.stdout.includes("STATUS:ready"), false);
	const seen = bash(`cat ${JSON.stringify(args)}`);
	assert.match(seen.stdout, /_SYSTEMD_INVOCATION_ID=new-id/);
});

test("«Готово» после строки нового запуска и открытого порта", () => {
	const run = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		UGOLK_WAIT_SLEEP=0
		ugolok_systemctl() {
			if [ "$1" = "is-active" ]; then return 0; fi
			if [ "$1" = "show" ]; then printf '%s\\n' "new-id"; return 0; fi
			return 0
		}
		ugolok_journalctl() {
			if printf '%s' "$*" | grep -q '_SYSTEMD_INVOCATION_ID=new-id'; then
				printf '%s\\n' "агент слушает :8443 (host=example.com)"
				return 0
			fi
			printf '%s\\n' "агент слушает :8443 (host=example.com)"
			return 0
		}
		ugolok_port_is_open() { return 0; }
		if ugolok_wait_listen; then echo STATUS:ready; else echo STATUS:wait; fi
	`);
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /STATUS:ready/);
});

test("пустой HOME получает каталог и GOCACHE, заданные значения остаются", () => {
	const dir = mkdtempSync(join(tmpdir(), "nay132-go-"));
	const home = join(dir, "home");
	const cache = join(dir, "cache");
	const fresh = bash(
		`
		UGOLK_INSTALL_LIB=1 source ${script}
		ugolok_prepare_go_env
		printf 'HOME=%s\\n' "$HOME"
		printf 'GOCACHE=%s\\n' "$GOCACHE"
		test -d "$GOCACHE"
		test -n "$HOME"
		`,
		{ HOME: "", GOCACHE: "", GOENV: "" },
	);
	assert.equal(fresh.status, 0, fresh.stderr);
	assert.match(fresh.stdout, /^HOME=\/tmp$|^HOME=.*$/m);
	assert.match(fresh.stdout, /^GOCACHE=.+/m);
	const kept = bash(`
		mkdir -p ${JSON.stringify(home)} ${JSON.stringify(cache)}
		HOME=${JSON.stringify(home)} GOCACHE=${JSON.stringify(cache)} bash -c '
			UGOLK_INSTALL_LIB=1 source ${script}
			ugolok_prepare_go_env
			printf "%s\\n%s\\n" "$HOME" "$GOCACHE"
		'
	`);
	assert.equal(kept.status, 0, kept.stderr);
	assert.equal(kept.stdout.trim(), `${home}\n${cache}`);
});
