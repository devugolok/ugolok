import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	readFileSync,
	writeFileSync,
	mkdirSync,
	rmSync,
	mkdtempSync,
	cpSync,
	chmodSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CI_CHECK = join(ROOT, "scripts/ci-check.sh");
const RELEASE_HASH = join(ROOT, "scripts/release-hash.sh");
const RELEASE_PACK = join(ROOT, "scripts/release-pack.sh");
const SERVE_UPDATES = join(ROOT, "scripts/serve-updates.sh");
const LIMIT_BYTES = 2000 * 1024;

function read(path) {
	assert.ok(existsSync(path), `нет файла ${path}`);
	return readFileSync(path, "utf8");
}

function run(script, args = [], env = {}) {
	return spawnSync("bash", [script, ...args], {
		cwd: ROOT,
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
}

test("ci-check.sh — источник истины проверки, без рекурсии и без serve", () => {
	const src = read(CI_CHECK);
	assert.match(src, /set -euo pipefail/);
	assert.match(src, /npm ci --ignore-scripts/);
	assert.match(src, /npm test/);
	assert.match(src, /npm run build/);
	assert.match(src, /dist\/index\.html/);
	assert.match(src, /dist\/service-worker\.js/);
	assert.match(src, /check-dist-size\.sh/);
	assert.equal(src.includes("npx serve"), false);
	assert.equal(src.includes("playwright"), false);
	assert.equal(src.includes("pull_request_target"), false);
});

test("ci-check.sh исполняемый и не содержит лимит 280 КБ", () => {
	const src = read(CI_CHECK);
	assert.equal(src.includes("280"), false);
	const st = spawnSync("test", ["-x", CI_CHECK]);
	assert.equal(st.status, 0, "ci-check.sh должен быть исполняемым");
	assert.ok(LIMIT_BYTES === 2048000);
});

test("check-dist-size.sh — единственное место лимита 2000 КБ, исполняемый", () => {
	const CHECK_DIST_SIZE = join(ROOT, "scripts/check-dist-size.sh");
	const src = read(CHECK_DIST_SIZE);
	assert.match(src, /set -euo pipefail/);
	assert.match(src, /dist\/index\.html/);
	assert.match(src, /2048000/);
	assert.match(src, /2000 KB/);
	assert.equal(src.includes("280"), false);
	const st = spawnSync("test", ["-x", CHECK_DIST_SIZE]);
	assert.equal(st.status, 0, "check-dist-size.sh должен быть исполняемым");
});

test("release-hash.sh — SKIP_BUILD+SKIP_GPG пишет SHA256SUMS на оба файла и не требует gpg", () => {
	mkdirSync(join(ROOT, "dist"), { recursive: true });
	const indexPath = join(ROOT, "dist/index.html");
	const swPath = join(ROOT, "dist/service-worker.js");
	if (!existsSync(indexPath)) writeFileSync(indexPath, "<html>cicd-fixture</html>\n");
	if (!existsSync(swPath)) writeFileSync(swPath, "/* cicd-fixture sw */\n");
	const sumsPath = join(ROOT, "dist/SHA256SUMS");
	const ascPath = join(ROOT, "dist/SHA256SUMS.asc");
	const hadAsc = existsSync(ascPath);
	if (existsSync(sumsPath)) rmSync(sumsPath);
	if (existsSync(ascPath)) rmSync(ascPath);

	const result = run(RELEASE_HASH, [], {
		SKIP_INSTALL: "1",
		SKIP_BUILD: "1",
		SKIP_GPG: "1",
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.ok(existsSync(sumsPath), "SHA256SUMS не создан");
	const sums = readFileSync(sumsPath, "utf8");
	assert.match(sums, /index\.html/);
	assert.match(sums, /service-worker\.js/);
	assert.equal(existsSync(ascPath), false, "при SKIP_GPG=1 .asc создавать нельзя");
	if (hadAsc) {
		// фикстура не восстанавливает чужую подпись — dist gitignored
	}
});

test("release-hash.sh — SKIP_BUILD без артефактов падает", () => {
	const isolated = mkdtempSync(join(tmpdir(), "ugolok-hash-"));
	mkdirSync(join(isolated, "scripts"), { recursive: true });
	cpSync(RELEASE_HASH, join(isolated, "scripts/release-hash.sh"));
	const result = spawnSync("bash", ["scripts/release-hash.sh"], {
		cwd: isolated,
		encoding: "utf8",
		env: { ...process.env, SKIP_INSTALL: "1", SKIP_BUILD: "1", SKIP_GPG: "1" },
	});
	assert.notEqual(result.status, 0);
	rmSync(isolated, { recursive: true, force: true });
});

test("release-pack.sh собирает dist-updates/latest и dist-updates/<tag>", () => {
	mkdirSync(join(ROOT, "dist"), { recursive: true });
	if (!existsSync(join(ROOT, "dist/index.html"))) {
		writeFileSync(join(ROOT, "dist/index.html"), "<html>cicd-fixture</html>\n");
	}
	if (!existsSync(join(ROOT, "dist/service-worker.js"))) {
		writeFileSync(join(ROOT, "dist/service-worker.js"), "/* cicd-fixture sw */\n");
	}
	const result = run(RELEASE_PACK, ["v0.0.0-devtest"], {
		SKIP_INSTALL: "1",
		SKIP_BUILD: "1",
		SKIP_GPG: "1",
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	const rootDir = join(ROOT, "dist-updates");
	const latest = join(rootDir, "latest");
	const tagged = join(rootDir, "v0.0.0-devtest");
	for (const dir of [rootDir, latest, tagged]) {
		assert.ok(existsSync(dir), `нет ${dir}`);
	}
	for (const dir of [latest, tagged]) {
		for (const file of [
			"index.html",
			"service-worker.js",
			"SHA256SUMS",
			"version.json",
			"config.example.json",
		]) {
			assert.ok(existsSync(join(dir, file)), `нет ${dir}/${file}`);
		}
	}
	assert.ok(existsSync(join(rootDir, "version.json")));
	assert.ok(existsSync(join(rootDir, "changelog.md")));
	const manifest = JSON.parse(readFileSync(join(rootDir, "version.json"), "utf8"));
	assert.equal(manifest.name, "ugolok");
	assert.equal(manifest.version, "0.0.0-devtest");
	assert.equal(manifest.gitTag, "v0.0.0-devtest");
	assert.equal(typeof manifest.gitSha, "string");
	assert.ok(manifest.gitSha.length >= 7);
	assert.equal(typeof manifest.buildHash, "string");
	assert.match(manifest.buildHash, /^[0-9a-f]{64}$/);
	assert.equal(manifest.minClientVersion, "0.0.0-devtest");
	assert.equal(manifest.channels.web.url, "/index.html");
	assert.equal(manifest.updatesBaseUrl, "https://updates.ugolok.tech");
	assert.match(manifest.releasedAt, /T.*Z$/);
	assert.equal(existsSync(join(ROOT, "dist-release")), false);
});

test("serve-updates.sh слушает 8787 и не запускает CI-сервер из себя как обязательный шаг pack", () => {
	const src = read(SERVE_UPDATES);
	assert.match(src, /8787/);
	assert.match(src, /dist-updates/);
	const st = spawnSync("test", ["-x", SERVE_UPDATES]);
	assert.equal(st.status, 0);
});

test("GitHub Actions ci.yml вызывает ci-check, Node 22, без pull_request_target", () => {
	const src = read(join(ROOT, ".github/workflows/ci.yml"));
	assert.match(src, /pull_request/);
	assert.match(src, /push/);
	assert.match(src, /ubuntu-latest/);
	assert.match(src, /contents:\s*read/);
	assert.match(src, /node-version:\s*['"]?22['"]?/);
	assert.match(src, /scripts\/ci-check\.sh/);
	assert.equal(src.includes("pull_request_target"), false);
	assert.equal(src.includes("npx serve"), false);
});

test("GitHub Actions release.yml на semver-тег, pack, публикация в Forgejo Releases", () => {
	const src = read(join(ROOT, ".github/workflows/release.yml"));
	assert.match(src, /v\*\.\*\.\*/);
	assert.match(src, /scripts\/ci-check\.sh/);
	assert.match(src, /scripts\/release-pack\.sh/);
	assert.match(src, /actions\/checkout@v5/);
	assert.match(src, /actions\/setup-node@v6/);
	// Публикация в GitHub Release (contents: write + action) больше не
	// нужна — релиз целиком живёт на Forgejo (TZ-release-pipeline), job
	// publish пишет туда через REST API своим токеном.
	assert.match(src, /FORGEJO_RELEASE_TOKEN/);
	assert.match(src, /git\.ugolok\.tech/);
	assert.match(src, /scripts\/publish-forgejo-assets\.sh/);
	assert.match(src, /scripts\/expect-forgejo-assets\.sh/);
	assert.equal(src.includes("actions/upload-artifact"), false);
	assert.equal(src.includes("actions/download-artifact"), false);
	assert.equal(src.includes("npx serve"), false);
	assert.equal(src.includes("pull_request_target"), false);
});

test("publish-forgejo-assets.sh называет ассеты как прежний job publish и не ходит в сеть в DRY_RUN", () => {
	const script = join(ROOT, "scripts/publish-forgejo-assets.sh");
	const dir = mkdtempSync(join(tmpdir(), "ugolok-forgejo-assets-"));
	try {
		mkdirSync(join(dir, "latest"));
		writeFileSync(join(dir, "version.json"), "{}\n");
		writeFileSync(join(dir, "latest/version.json"), "{}\n");
		const ok = spawnSync("bash", [
			script,
			"v0.0.21",
			"pwa",
			dir,
			join(dir, "version.json"),
			join(dir, "latest/version.json"),
		], { encoding: "utf8", env: { ...process.env, DRY_RUN: "1" } });
		assert.equal(ok.status, 0, ok.stderr || ok.stdout);
		assert.equal(ok.stdout, "v0.0.21-pwa-version.json\nv0.0.21-pwa-latest_version.json\n");
		const missing = spawnSync("bash", [script, "v0.0.21", "pwa", dir, join(dir, "nope.json")], { encoding: "utf8", env: { ...process.env, DRY_RUN: "1" } });
		assert.notEqual(missing.status, 0);
		assert.match(missing.stderr, /нет файла/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("publish-forgejo-assets.sh отдаёт curl латинский путь, а имя ассета с «Уголок» сохраняет", () => {
	const script = join(ROOT, "scripts/publish-forgejo-assets.sh");
	const dir = mkdtempSync(join(tmpdir(), "ugolok-forgejo-curl-"));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const log = join(dir, "curl.log");
	writeFileSync(join(bin, "curl"), `#!/bin/bash
printf '%s\\n' "$*" >> "$CURL_LOG"
payload=""
for arg in "$@"; do
  case "$arg" in
    attachment=@*) payload="\${arg#attachment=@}" ;;
  esac
done
if [ -n "$payload" ]; then
  # В UTF-8 локали класс [ -~] не байтовый и помечает латинский путь как «не-ASCII».
  if printf '%s' "$payload" | LC_ALL=C grep -q '[^ -~]'; then
    echo "non-ascii payload" >&2
    exit 26
  fi
  [ -f "$payload" ] || { echo "missing payload" >&2; exit 26; }
  exit 0
fi
if [[ "$*" == *"/releases/tags/"* ]]; then
  echo '{"id":1}'
  exit 0
fi
echo '{"id":1,"assets":[]}'
exit 0
`);
	chmodSync(join(bin, "curl"), 0o755);
	writeFileSync(join(dir, "Уголок_0.0.22_x64-setup.exe"), "msi\n");
	const result = spawnSync("bash", [
		script, "v0.0.22", "windows", dir, join(dir, "Уголок_0.0.22_x64-setup.exe"),
	], {
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			FORGEJO_RELEASE_TOKEN: "test-token",
			CURL_LOG: log,
		},
	});
	try {
		assert.equal(result.status, 0, result.stderr || result.stdout);
		assert.match(result.stdout, /загружено: v0\.0\.22-windows-Уголок_0\.0\.22_x64-setup\.exe/);
		const trace = readFileSync(log, "utf8");
		const upload = trace.split("\n").find((line) => line.includes("attachment=@"));
		assert.ok(upload, trace);
		const payload = upload.slice(upload.indexOf("attachment=@") + "attachment=@".length).trim();
		assert.equal(payload.includes("Уголок"), false, payload);
		assert.equal(/[^\u0020-\u007e]/.test(payload), false, payload);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("publish-forgejo-assets.sh на bash 3.2 шлёт целый JSON, а не куски скобок", () => {
	const script = join(ROOT, "scripts/publish-forgejo-assets.sh");
	const dir = mkdtempSync(join(tmpdir(), "ugolok-forgejo-json-"));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const bodyFile = join(dir, "body.json");
	writeFileSync(join(bin, "curl"), `#!/bin/bash
data=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-d" ]; then data="$arg"; fi
  prev="$arg"
done
if [ -n "$data" ]; then
  printf '%s' "$data" > "$CURL_BODY"
  echo '{"id":1}'
  exit 0
fi
if [[ "$*" == *"/releases/tags/"* ]]; then
  exit 22
fi
echo '{"id":1,"assets":[]}'
exit 0
`);
	chmodSync(join(bin, "curl"), 0o755);
	writeFileSync(join(dir, "app.dmg"), "dmg\n");
	const result = spawnSync("/bin/bash", [
		script, "v0.0.22", "macos", dir, join(dir, "app.dmg"),
	], {
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			FORGEJO_RELEASE_TOKEN: "test-token",
			CURL_BODY: bodyFile,
			TAG: "v0.0.22",
		},
	});
	try {
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const body = JSON.parse(readFileSync(bodyFile, "utf8"));
		assert.equal(body.tag_name, "v0.0.22");
		assert.equal(body.name, "v0.0.22");
		assert.equal(body.draft, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Forgejo ci.yml и GitHub ci.yml копируют смысл друг друга, не второй алгоритм", () => {
	const gCi = read(join(ROOT, ".github/workflows/ci.yml"));
	const fCi = read(join(ROOT, ".forgejo/workflows/ci.yml"));
	assert.match(fCi, /scripts\/ci-check\.sh/);
	assert.match(gCi, /scripts\/ci-check\.sh/);
	assert.equal(fCi.includes("npx serve"), false);
});

test("release-hash.sh — без SKIP_GPG и без ключа не падает на set -u", () => {
	mkdirSync(join(ROOT, "dist"), { recursive: true });
	if (!existsSync(join(ROOT, "dist/index.html"))) {
		writeFileSync(join(ROOT, "dist/index.html"), "<html>cicd-fixture</html>\n");
	}
	if (!existsSync(join(ROOT, "dist/service-worker.js"))) {
		writeFileSync(join(ROOT, "dist/service-worker.js"), "/* cicd-fixture sw */\n");
	}
	const result = spawnSync("bash", [RELEASE_HASH], {
		cwd: ROOT,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			SKIP_INSTALL: "1",
			SKIP_BUILD: "1",
		},
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stderr, /GPG-подпись пропущена/);
});

test("release-pack.sh нормализует версию без префикса v", () => {
	mkdirSync(join(ROOT, "dist"), { recursive: true });
	if (!existsSync(join(ROOT, "dist/index.html"))) {
		writeFileSync(join(ROOT, "dist/index.html"), "<html>cicd-fixture</html>\n");
	}
	if (!existsSync(join(ROOT, "dist/service-worker.js"))) {
		writeFileSync(join(ROOT, "dist/service-worker.js"), "/* cicd-fixture sw */\n");
	}
	const result = run(RELEASE_PACK, ["1.2.3"], {
		SKIP_INSTALL: "1",
		SKIP_BUILD: "1",
		SKIP_GPG: "1",
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	const manifest = JSON.parse(readFileSync(join(ROOT, "dist-updates/version.json"), "utf8"));
	assert.equal(manifest.version, "1.2.3");
	assert.equal(manifest.gitTag, "v1.2.3");
	assert.ok(existsSync(join(ROOT, "dist-updates/v1.2.3/index.html")));
});

test("docs и скелет: dist-updates, ветки dev/main/prod, нет Traefik", () => {
	const delivery = read(join(ROOT, "docs/delivery.md"));
	assert.match(delivery, /dist-updates/);
	assert.match(delivery, /dev` → `test\.ugolok\.tech/);
	assert.match(delivery, /prod` → `ugolok\.tech/);
	assert.equal(delivery.includes("Traefik"), false);
	const compose = read(join(ROOT, "deploy/compose.yml"));
	assert.match(compose, /^\s+web:/m);
	assert.match(compose, /^\s+relay:/m);
	assert.match(compose, /^\s+blossom:/m);
	assert.match(compose, /^\s+turn:/m);
	assert.match(compose, /^\s+proxy:/m);
	assert.match(compose, /caddy/i);
	assert.equal(compose.toLowerCase().includes("traefik"), false);
	const gi = read(join(ROOT, ".gitignore"));
	assert.match(gi, /dist-updates\//);
	assert.match(gi, /deploy\/\.env/);
	assert.match(gi, /deploy\/island\/coturn\.conf/);
});

test("deploy/island — боевой стек ugolok.tech без секрета TURN", () => {
	const example = read(join(ROOT, "deploy/island/coturn.conf.example"));
	assert.match(example, /static-auth-secret=CHANGE_ME/);
	assert.match(example, /use-auth-secret/);
	assert.equal(example.includes("lt-cred-mech"), false);
	// Совпадает с продом после настройки 2026-10-22: полный диапазон, квоты 200/2000, без verbose,
	// и в шапке — что ещё нужно на VPS (UFW и sysctl).
	assert.match(example, /^min-port=49152$/m);
	assert.match(example, /^max-port=65535$/m);
	assert.match(example, /^total-quota=2000$/m);
	assert.match(example, /^user-quota=200$/m);
	assert.match(example, /^max-bps=1000000$/m);
	assert.doesNotMatch(example, /^verbose/m);
	assert.match(example, /ufw allow 49152:65535\/udp/);
	assert.match(example, /\/etc\/sysctl\.d\/90-ugolok-turn\.conf/);
	for (const line of ["net.core.rmem_max = 16777216", "net.core.wmem_max = 16777216", "net.core.netdev_max_backlog = 5000"]) assert.ok(example.includes(line), line);
	// Остальные конфиги coturn (агент, локальный dev) — те же порты и квоты, что прод.
	for (const rel of ["agent/compose/coturn.conf.tmpl", "server/coturn/turnserver.conf"]) {
		const conf = read(join(ROOT, rel));
		for (const re of [/^min-port=49152$/m, /^max-port=65535$/m, /^total-quota=2000$/m, /^user-quota=200$/m]) assert.match(conf, re, rel);
	}
	assert.equal(existsSync(join(ROOT, "deploy/island/coturn.conf")), false);
	const caddy = read(join(ROOT, "deploy/caddy/prod.caddy"));
	assert.match(caddy, /relay\.ugolok\.tech/);
	assert.match(caddy, /alpn http\/1\.1/);
	assert.match(caddy, /header -Alt-Svc/);
	const compose = read(join(ROOT, "deploy/island/docker-compose.yml"));
	assert.match(compose, /ugolok-coturn/);
	assert.match(compose, /nobody:nogroup/);
	// db_path в blossom-config.yml — ./data/…; volume должен быть /app/data,
	// не /app/db (в образе /app/db — SQL-миграции upstream, не sqlite).
	assert.match(compose, /\/var\/lib\/ugolok\/blossom:\/app\/data/);
	assert.match(read(join(ROOT, "deploy/island/blossom-config.yml")), /database\.sqlite3/);
	assert.ok(existsSync(join(ROOT, "deploy/island/relay.Dockerfile")));
});

test("ТЗ-01: остров и тестовый остров берут один и тот же пинованный образ Blossom", () => {
	const files = ["deploy/island/docker-compose.yml", "deploy/island-test/docker-compose.yml"];
	const tags = files.map((f) => {
		const text = read(join(ROOT, f));
		// до следующего сервиса верхнего уровня (на island-test за blossom идут ntfy/мост профиля push)
		const start = text.indexOf("\n  blossom:");
		const next = text.slice(start + 1).search(/\n  [a-z][a-z0-9-]*:\s*\n/);
		const blossom = text.slice(start, next >= 0 ? start + 1 + next : undefined);
		const m = /^\s+image:\s+(git\.ugolok\.tech\/naysy\/ugolok-blossom:\d+\.\d+\.\d+)\s*$/m.exec(blossom);
		assert.ok(m, f + ": blossom.image должен быть git.ugolok.tech/naysy/ugolok-blossom:X.Y.Z (точный тег, не latest)");
		assert.equal(/^\s+build:/m.test(blossom), false, f + ": blossom не собирается из исходников");
		return m[1];
	});
	assert.equal(new Set(tags).size, 1, "разные теги образа: " + tags.join(", "));
	const selfhost = read(join(ROOT, "agent/compose/docker-compose.yml"));
	assert.match(selfhost, /env_file:\s*\n\s+- \.\/blossom\.env/);
	const version = tags[0].split(":").pop();
	assert.match(selfhost, new RegExp(`image:\\s+ghcr\\.io/devugolok/ugolok-blossom:${version.replace(/\./g, "\\.")}\\s*$`, "m"));
	assert.equal(selfhost.includes("git.ugolok.tech/naysy/ugolok-blossom"), false);
});

function blossomService(text) {
	const start = text.indexOf("\n  blossom:");
	assert.ok(start >= 0, "нет сервиса blossom");
	const next = text.slice(start + 1).search(/\n  [a-z][a-z0-9-]*:\s*\n/);
	return text.slice(start, next >= 0 ? start + 1 + next : undefined);
}

function quotedExcludes(block) {
	return [...block.matchAll(/--exclude '([^']+)'/g)].map((m) => m[1]);
}

function islandForwardBlock(deploy) {
	const srcAt = deploy.indexOf('"$ISLAND_SRC/"');
	assert.ok(srcAt >= 0, "нет rsync выкладки острова");
	return deploy.slice(deploy.lastIndexOf("rsync -a --omit-dir-times --delete", srcAt), srcAt);
}

function islandRollbackLine(deploy) {
	const line = deploy.split("\n").find((item) => item.includes('"$ISLAND_PREV/" "$ISLAND_DST/"'));
	assert.ok(line, "нет rsync отката острова");
	return line;
}

test("blossom.env не в git и исключён из rsync выкладки и отката", () => {
	const deploy = read(join(ROOT, "scripts/deploy-env.sh"));
	const gi = read(join(ROOT, ".gitignore"));
	for (const rel of ["deploy/island/blossom.env", "deploy/island-test/blossom.env"]) {
		assert.match(gi, new RegExp(rel.replaceAll(".", "\\.")));
		const ign = spawnSync("git", ["check-ignore", "-q", "--", rel], { cwd: ROOT });
		assert.equal(ign.status, 0, `${rel} должен быть в gitignore`);
		const tracked = spawnSync("git", ["ls-files", "--", rel], { cwd: ROOT, encoding: "utf8" });
		assert.equal(tracked.status, 0);
		assert.equal(tracked.stdout, "");
		assert.equal(existsSync(join(ROOT, rel)), false, `${rel} не должен лежать в дереве`);
	}

	const forwardExcludes = quotedExcludes(islandForwardBlock(deploy));
	assert.ok(forwardExcludes.includes("blossom.env"), islandForwardBlock(deploy));
	assert.match(islandRollbackLine(deploy), /--exclude blossom\.env/);
});

test("живой rsync: --delete сохраняет blossom.env при выкладке и откате", (t) => {
	const rsyncBin = spawnSync("rsync", ["--version"], { encoding: "utf8" });
	if (rsyncBin.status !== 0) {
		t.skip("rsync отсутствует — живой прогон --delete не выполнен");
		return;
	}
	const deploy = read(join(ROOT, "scripts/deploy-env.sh"));
	const forwardExcludes = quotedExcludes(islandForwardBlock(deploy));
	assert.ok(forwardExcludes.includes("blossom.env"));
	const rollbackLine = islandRollbackLine(deploy);
	assert.match(rollbackLine, /--exclude blossom\.env/);
	const dir = mkdtempSync(join(tmpdir(), "blossom-env-rsync-"));
	try {
		const src = join(dir, "src");
		const dst = join(dir, "dst");
		const prev = join(dir, "prev");
		mkdirSync(src);
		mkdirSync(dst);
		mkdirSync(prev);
		// Разная длина: rsync сравнивает размер и mtime, одинаковый размер при более новом
		// mtime назначения он не переписывает.
		writeFileSync(join(src, "docker-compose.yml"), "new-compose\n");
		writeFileSync(join(dst, "docker-compose.yml"), "old\n");
		writeFileSync(join(dst, "gone.txt"), "stale\n");
		writeFileSync(join(dst, "blossom.env"), "PRESERVE_MARKER=1\n", { mode: 0o600 });
		const forwardRun = spawnSync(
			"rsync",
			["-a", "--omit-dir-times", "--delete", ...forwardExcludes.flatMap((e) => ["--exclude", e]), `${src}/`, `${dst}/`],
			{ encoding: "utf8" },
		);
		assert.equal(forwardRun.status, 0, forwardRun.stderr);
		assert.equal(readFileSync(join(dst, "blossom.env"), "utf8"), "PRESERVE_MARKER=1\n");
		assert.equal(readFileSync(join(dst, "docker-compose.yml"), "utf8"), "new-compose\n");
		assert.equal(existsSync(join(dst, "gone.txt")), false);

		writeFileSync(join(prev, "docker-compose.yml"), "rolled-back-compose\n");
		writeFileSync(join(prev, "blossom.env"), "OLD_MARKER=1\n");
		writeFileSync(join(dst, "blossom.env"), "CHANGED_MARKER=2\n", { mode: 0o600 });
		const rollbackExcludes = [...rollbackLine.matchAll(/--exclude (\S+)/g)].map((m) => m[1]);
		const rollbackRun = spawnSync(
			"rsync",
			["-a", "--delete", "--omit-dir-times", ...rollbackExcludes.flatMap((e) => ["--exclude", e]), `${prev}/`, `${dst}/`],
			{ encoding: "utf8" },
		);
		assert.equal(rollbackRun.status, 0, rollbackRun.stderr);
		assert.equal(readFileSync(join(dst, "blossom.env"), "utf8"), "CHANGED_MARKER=2\n");
		assert.equal(readFileSync(join(dst, "docker-compose.yml"), "utf8"), "rolled-back-compose\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("без blossom.env Compose-файл оставляет storage.mode disk", () => {
	for (const rel of ["deploy/island/docker-compose.yml", "deploy/island-test/docker-compose.yml"]) {
		const blossom = blossomService(read(join(ROOT, rel)));
		assert.match(blossom, /env_file:\s*\n\s+- path: \.\/blossom\.env\n\s+required: false/);
		assert.equal(/^\s+- \.\/blossom\.env\s*$/m.test(blossom), false, `${rel}: короткий env_file делает файл обязательным`);
	}
	for (const rel of ["deploy/island/blossom-config.yml", "deploy/island-test/blossom-config.yml"]) {
		assert.match(read(join(ROOT, rel)), /^storage:\n  mode: disk$/m, rel);
	}
	const testCfg = read(join(ROOT, "deploy/island-test/blossom-config.yml"));
	const prodCfg = read(join(ROOT, "deploy/island/blossom-config.yml"));
	assert.match(testCfg, /cache:\n    max_bytes: 33554432\n    min_free_pct: 13\n/);
	assert.match(prodCfg, /cache:\n    max_bytes: 562141607\n    min_free_pct: 10\n/);
});

test("живой docker compose: config без blossom.env и с ним", (t) => {
	const ver = spawnSync("docker", ["compose", "version", "--short"], { encoding: "utf8" });
	if (ver.status !== 0) {
		t.skip("docker compose отсутствует — живой config не выполнен");
		return;
	}
	const m = /(\d+)\.(\d+)\.(\d+)/.exec(ver.stdout.trim());
	assert.ok(m, ver.stdout);
	const major = Number(m[1]);
	const minor = Number(m[2]);
	assert.ok(major > 2 || (major === 2 && minor >= 24), `Compose ${ver.stdout.trim()} не умеет env_file.required (нужен 2.24+)`);

	const dir = mkdtempSync(join(tmpdir(), "blossom-env-compose-"));
	try {
		cpSync(join(ROOT, "deploy/island"), join(dir, "island"), { recursive: true });
		cpSync(join(ROOT, "deploy/island-test"), join(dir, "island-test"), { recursive: true });
		for (const name of ["turncreds.env", "push-bridge.env", "push-bridge-plugin.env", "coturn.conf"]) {
			writeFileSync(join(dir, "island", name), "\n");
		}
		mkdirSync(join(dir, "island", "relay-src"), { recursive: true });
		mkdirSync(join(dir, "island", "agent-src"), { recursive: true });
		mkdirSync(join(dir, "island", "policy"), { recursive: true });
		mkdirSync(join(dir, "island", "policy-conf"), { recursive: true });
		writeFileSync(join(dir, "island", "relay-src", "relay.Dockerfile"), "\n");
		writeFileSync(join(dir, "island", "agent-src", "turncreds-server.Dockerfile"), "\n");
		writeFileSync(join(dir, "island", "agent-src", "push-bridge-server.Dockerfile"), "\n");
		mkdirSync(join(dir, "island-test", "policy"), { recursive: true });
		mkdirSync(join(dir, "island-test", "policy-conf"), { recursive: true });
		mkdirSync(join(dir, "island-test", "agent-src"), { recursive: true });
		writeFileSync(join(dir, "island-test", "agent-src", "push-bridge-server.Dockerfile"), "\n");

		function configOf(project) {
			return spawnSync(
				"docker",
				["compose", "-f", join(project, "docker-compose.yml"), "--project-directory", project, "config"],
				{ encoding: "utf8" },
			);
		}

		for (const name of ["island", "island-test"]) {
			const project = join(dir, name);
			assert.equal(existsSync(join(project, "blossom.env")), false);
			const missing = configOf(project);
			assert.equal(missing.status, 0, missing.stderr);
			const service = blossomService("\n" + missing.stdout);
			assert.equal(/STORAGE_MODE/.test(service), false, service);
			assert.equal(/\n    environment:\n/.test(service), false, service);

			writeFileSync(join(project, "blossom.env"), "STORAGE_MODE=s3\nS3_BUCKET=placeholder-bucket\n", { mode: 0o600 });
			const present = configOf(project);
			assert.equal(present.status, 0, present.stderr);
			const loaded = blossomService("\n" + present.stdout);
			assert.match(loaded, /STORAGE_MODE: s3/);
			assert.match(loaded, /S3_BUCKET: placeholder-bucket/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("security: TURN без релея во внутренние сети, Caddy admin API за сокетом, HSTS", () => {
	const coturn = read(join(ROOT, "deploy/island/coturn.conf.example"));
	// TURN раздаёт публичные креды без проверки личности (этап 6) — без явного
	// denied-peer-ip держатель кредов может попросить coturn соединить его с
	// облачной metadata (169.254/16), приватными сетями или localhost.
	assert.match(coturn, /denied-peer-ip=169\.254\.0\.0-169\.254\.255\.255/);
	assert.match(coturn, /denied-peer-ip=127\.0\.0\.0-127\.255\.255\.255/);
	assert.match(coturn, /denied-peer-ip=10\.0\.0\.0-10\.255\.255\.255/);
	assert.match(coturn, /denied-peer-ip=172\.16\.0\.0-172\.31\.255\.255/);
	assert.match(coturn, /denied-peer-ip=192\.168\.0\.0-192\.168\.255\.255/);
	assert.match(coturn, /denied-peer-ip=::1/);
	// deny собственного IP + allowed-peer-ip на него: иначе TURN↔TURN
	// (оба за CGNAT) ловит 403 Forbidden IP на CREATE_PERMISSION.
	assert.match(coturn, /denied-peer-ip=130\.17\.31\.118/);
	assert.match(coturn, /allowed-peer-ip=130\.17\.31\.118/);
	assert.match(coturn, /total-quota=\d+/);
	assert.match(coturn, /user-quota=\d+/);
	assert.match(coturn, /max-bps=\d+/);

	// 127.0.0.1:2019 (дефолт Caddy admin API) не требует аутентификации и
	// доступен любому локальному процессу/контейнеру с network_mode: host
	// (coturn — именно такой) — POST /load туда подменяет всю конфигурацию.
	const globalCaddyfile = read(join(ROOT, "deploy/caddy/Caddyfile"));
	assert.match(globalCaddyfile, /admin unix\/\/run\/caddy\/admin\.sock/);

	const prodCaddyForHsts = read(join(ROOT, "deploy/caddy/prod.caddy"));
	const testCaddyForHsts = read(join(ROOT, "deploy/caddy/test.caddy"));
	for (const site of [prodCaddyForHsts, testCaddyForHsts]) {
		const headerBlocks = site.match(/X-Content-Type-Options nosniff/g) || [];
		const hstsBlocks = site.match(/Strict-Transport-Security "max-age=31536000"/g) || [];
		assert.ok(headerBlocks.length > 0);
		assert.equal(hstsBlocks.length, headerBlocks.length, "HSTS должен стоять в каждом header {} блоке сайта");
	}
});

test("pipeline: deploy-env, test-остров, Caddy test, Forgejo deploy workflows", () => {
	const deploy = read(join(ROOT, "scripts/deploy-env.sh"));
	assert.match(deploy, /usage: \$0 test\|prod/);
	assert.match(deploy, /relay\.test\.ugolok\.tech/);
	const st = spawnSync("test", ["-x", join(ROOT, "scripts/deploy-env.sh")]);
	assert.equal(st.status, 0, "deploy-env.sh должен быть исполняемым");
	const syntax = spawnSync("bash", ["-n", join(ROOT, "scripts/deploy-env.sh")]);
	assert.equal(syntax.status, 0, syntax.stderr);
	assert.equal(spawnSync("test", ["-x", join(ROOT, "scripts/apply-caddy.sh")]).status, 0);
	assert.equal(spawnSync("bash", ["-n", join(ROOT, "scripts/apply-caddy.sh")]).status, 0);

	// Этап 1: test-ветка деплоя вызывает apply-caddy только режимом site, prod — full.
	const testBranch = deploy.slice(deploy.indexOf('if [[ "$ENV" == "test" ]]'), deploy.indexOf("else"));
	const prodBranch = deploy.slice(deploy.indexOf("else"), deploy.indexOf("ICE_JSON="));
	assert.match(testBranch, /CADDY_MODE=site/);
	assert.equal(/CADDY_MODE=full/.test(testBranch), false, "test-ветка не должна вызывать full");
	assert.match(prodBranch, /CADDY_MODE=full/);
	assert.match(deploy, /"\$APPLY_CADDY" "\$CADDY_MODE" "\$ROOT" "\$CADDY_SITE"/);
	assert.match(deploy, /sudo -n "\$APPLY_CADDY" "\$CADDY_MODE" "\$ROOT" "\$CADDY_SITE"/);

	const applyCaddy = read(join(ROOT, "scripts/apply-caddy.sh"));
	assert.match(applyCaddy, /MODE="\$\{1:\?site or full\}"/);
	assert.match(applyCaddy, /grep -qE '\^\[\[:space:\]\]\*import\[\[:space:\]\]\+\/etc\/caddy\/sites\/\\\*\\\.caddy'/);
	assert.match(applyCaddy, /сначала full/);

	// Этап 2: тесты внутри деплоя (контейнер) + проверка размера на хосте (post-контейнер).
	// ОТДЕЛЬНЫМИ строками — под set -e команда внутри "A && B && C", кроме
	// последней, не триггерит errexit (задокументированное исключение bash):
	// живая проверка (Forgejo Actions run #26) поймала именно это — npm test
	// упал, но npm run build/config.json всё равно "прошли", docker run вернул 0.
	assert.match(deploy, /set -euo pipefail\nexport BUILD_DEFAULT_ICE_SERVERS/);
	assert.match(deploy, /^npm ci --ignore-scripts$/m);
	assert.match(deploy, /^npm test$/m);
	assert.match(deploy, /^npm run build$/m);
	assert.equal(/npm (ci|test|run build) &&/.test(deploy), false, "npm-команды сборки не должны быть в одном && -списке — errexit их не ловит");
	assert.match(deploy, /bash "\$ROOT\/scripts\/check-dist-size\.sh"/);

	// Живая проверка (прод, run #30): $WWW уже существовал до этого скрипта и
	// принадлежит не ugolok — utimensat() на чужую директорию (не файл) падает
	// даже при праве записи внутрь. Без --omit-dir-times rsync копирует все
	// файлы успешно, но получает exit 23 на попытке проставить время самому
	// каталогу назначения — set -e роняет деплой ПОСЛЕ transfer, до
	// docker compose/apply-caddy.
	assert.match(deploy, /rsync -rltD --omit-dir-times --delete/);
	assert.match(deploy, /rsync -a --omit-dir-times --delete/);

	// Живая проверка (прод, run #33): --delete на island-rsync без исключения
	// turncreds.env стирал секрет оператора (не в git, живёт только на VPS,
	// как coturn.conf) в ЭТОМ ЖЕ прогоне, до docker compose up, который его
	// тут же требует через env_file.
	const islandRsyncBlock = deploy.slice(deploy.indexOf("rsync -a --omit-dir-times"), deploy.indexOf('"$ISLAND_SRC/"'));
	assert.match(islandRsyncBlock, /--exclude 'coturn\.conf'/);
	assert.match(islandRsyncBlock, /--exclude 'turncreds\.env'/);
	// Живая проверка (прод, run 210, 2026-10-01): ровно тот же класс бага —
	// push-bridge.env/push-bridge-plugin.env (Э-PUSH П1, созданы вручную на
	// VPS заранее) стёрты этим же --delete в первом prod-деплое, который их
	// добавил в docker-compose.yml (env_file) — деплой упал тут же.
	assert.match(islandRsyncBlock, /--exclude 'push-bridge\.env'/);
	assert.match(islandRsyncBlock, /--exclude 'push-bridge-plugin\.env'/);
	// notify-webhook: .env оператора (COMPOSE_PROFILES=push на island-test) — тот же класс.
	assert.match(islandRsyncBlock, /--exclude '\.env'/);
	// blossom.env — ключи S3/R2, тот же класс: --delete не должен стирать файл оператора.
	assert.match(islandRsyncBlock, /--exclude 'blossom\.env'/);

	// Этап 3: кэш npm с хоста (не с нуля на каждый push) + лимит памяти контейнера сборки.
	assert.match(deploy, /NPM_CACHE="\$\{UGOLK_NPM_CACHE:-\/var\/cache\/ugolok-npm\}"/);
	assert.match(deploy, /NPM_CACHE_MOUNT=\(-v "\$NPM_CACHE:\/tmp\/npm"\)/);
	assert.match(deploy, /NPM_CACHE_MOUNT=\(\)/);
	assert.match(deploy, /"\$\{NPM_CACHE_MOUNT\[@\]\+"\$\{NPM_CACHE_MOUNT\[@\]\}"\}"/);
	assert.match(deploy, /--memory="\$\{UGOLK_BUILD_MEMORY:-2g\}"/);
	assert.match(deploy, /--memory-swap="\$\{UGOLK_BUILD_MEMORY_SWAP:-3g\}"/);
	const testCaddy = read(join(ROOT, "deploy/caddy/test.caddy"));
	assert.match(testCaddy, /test\.ugolok\.tech/);
	assert.match(testCaddy, /127\.0\.0\.1:7778/);
	const testCompose = read(join(ROOT, "deploy/island-test/docker-compose.yml"));
	assert.match(testCompose, /ugolok-test-relay/);
	assert.match(testCompose, /127\.0\.0\.1:7778:7777/);
	assert.equal(/^\s+coturn:/m.test(testCompose), false);
	const dt = read(join(ROOT, ".forgejo/workflows/deploy-test.yml"));
	assert.match(dt, /branches:\s*\[dev\]/);
	assert.match(dt, /deploy-env\.sh test/);
	assert.match(dt, /runs-on:\s*ugolok/);
	const dp = read(join(ROOT, ".forgejo/workflows/deploy-prod.yml"));
	assert.match(dp, /branches:\s*\[prod\]/);
	assert.match(dp, /deploy-env\.sh prod/);

	// Этап 6: пароль TURN больше не в сборке — ни секретного файла, ни username/credential в ICE_JSON.
	assert.equal(deploy.includes("TURN_USERNAME"), false);
	assert.equal(deploy.includes("TURN_PASSWORD"), false);
	assert.equal(deploy.includes("UGOLK_BUILD_ENV"), false);
	assert.equal(deploy.includes('source "$SECRETS"'), false);
	assert.match(deploy, /ICE_JSON='\[.*\]'/);

	// Pubkey админа острова: с хоста или из env, 64 hex, в git не кладём.
	assert.match(deploy, /UGOLK_ADMIN_PUBKEY_FILE:-\/opt\/ugolok\/secrets\/admin-pubkey/);
	assert.match(deploy, /-e BUILD_ADMIN_PUBKEY="\$\{BUILD_ADMIN_PUBKEY:-\}"/);
	assert.match(deploy, /\[0-9a-fA-F\]\{64\}/);
	assert.equal(deploy.includes("npub1"), false);
	assert.equal(/username|credential/.test(deploy.match(/ICE_JSON='(\[.*\])'/)[1]), false, "ICE_JSON не должен нести username/credential");
	assert.match(deploy, /turnCredentialsUrl:\\"\/api\/turn-credentials\\"/);
	// Живая находка (владелец, релиз v0.0.1, 2026-10-02) — pushBridge никогда
	// не попадал в config.json ни на одном окружении, из-за чего весь экран
	// "Уведомления в фоне" был невидим (isPushSupported() требует строку).
	// Остров без push-bridge-server (test) не должен его получать (ИП6) —
	// только prod, тем же "остров себя не выдаёт" принципом, что уже есть у
	// push-forward.mjs (tests/push-forward.test.js).
	assert.match(deploy, /isProd\s*\?\s*\{pushBridge:\\"https:\/\/relay\.ugolok\.tech\/push\\"\}\s*:\s*\{\}/);

	// Этап 7: flock (два быстрых push не гонят rsync --delete параллельно),
	// BUILD_HASH с хоста, схлопнутые if/elif (было — два одинаковых блока).
	assert.match(deploy, /exec 9>"\/tmp\/ugolok-deploy-\$ENV\.lock"/);
	assert.match(deploy, /^flock 9$/m);
	assert.match(deploy, /BUILD_HASH="\$\(git -C "\$ROOT" rev-parse --short HEAD\)"/);
	assert.match(deploy, /-e BUILD_HASH="\$BUILD_HASH"/);
	assert.equal(deploy.includes("APPLY_PROD_ISLAND"), false);
	assert.equal((deploy.match(/up -d --build/g) || []).length, 1, "docker compose up -d --build — один раз, не в двух одинаковых ветках");
	// Живая проверка (прод, run #42): без --build compose переиспользует уже
	// существующий образ ugolok-turncreds-server:local как есть — тег
	// статический, свежий agent-src сам по себе рекомпиляцию не триггерит.
	assert.match(deploy, /docker compose -f "\$ISLAND_DST\/docker-compose\.yml" --project-directory "\$ISLAND_DST" up -d --build/);
	// ТЗ-01: Blossom — готовый образ форка по пинованному тегу, деплой его не
	// собирает. Возврата к сборке из патчей быть не должно.
	assert.equal(deploy.includes(".blossom-patches.sha"), false);
	assert.equal(deploy.includes("build blossom"), false);
	assert.equal(deploy.includes("BLOSSOM_PATCHES"), false);
	assert.equal(/DEPLOY_IMAGES=\([^)]*ugolok-blossom/.test(deploy), false);
	// Смонтированные с хоста файлы (политика relay, конфиги) compose не замечает: перезапуск
	// точечный и по отпечатку, а не «всё после каждой выкладки» (на хосте Forgejo с раннером).
	assert.match(deploy, /restart_if_changed\(\)/);
	assert.match(deploy, /restart_if_changed "\$RELAY_RESTART_C" "\$STAMP_DIR\/relay"/);
	assert.match(deploy, /restart_if_changed "\$BLOSSOM_RESTART_C" "\$STAMP_DIR\/blossom"/);
	assert.match(deploy, /write-policy\.mjs/);
	assert.equal(/docker restart forgejo|docker restart ugolok-mail|restart coturn/.test(deploy), false, "перезапускаем только relay/blossom");
	// AUDIT-EGOROD H1: второй вызов — откат образов после провала проверки здоровья
	// (up --no-build --force-recreate на :prev-образах), не второй «up --build».
	assert.equal((deploy.match(/docker compose -f "\$ISLAND_DST\/docker-compose\.yml"/g) || []).length, 2, "up --build + откат --no-build, не больше");
	assert.match(deploy, /up -d --no-build --force-recreate/);
	assert.match(deploy, /island-health\.sh/);
	assert.match(deploy, /island-backup\.sh/);
	assert.match(deploy, /apply-caddy не применился/);
});

test("этап 6: turncreds-server — Caddy-роуты, compose, Dockerfile, coturn use-auth-secret", () => {
	const prodCaddy = read(join(ROOT, "deploy/caddy/prod.caddy"));
	const testCaddy = read(join(ROOT, "deploy/caddy/test.caddy"));
	for (const caddy of [prodCaddy, testCaddy]) {
		assert.match(caddy, /handle \/api\/turn-credentials \{/);
		assert.match(caddy, /reverse_proxy 127\.0\.0\.1:8090/);
		assert.match(caddy, /header \/api\/turn-credentials Cache-Control "no-store"/);
		// Живая проверка (test.ugolok.tech): голый try_files ВНЕ handle выполняется
		// раньше по встроенному порядку директив Caddy и переписывает путь на
		// /index.html до того, как handle /api/turn-credentials успевает
		// сработать — /api/turn-credentials отдавал SPA, не проксировался.
		// file_server/try_files обязаны быть внутри СВОЕГО handle {} (несколько
		// handle-блоков в одном сервере — единственный взаимоисключающий,
		// по-файлу-порядок в Caddy).
		assert.match(caddy, /handle \{\n\t\troot \*/);
		assert.equal(/^\troot \*/m.test(caddy), false, "root вне handle {} — try_files сработает раньше handle /api/...");
	}
	const compose = read(join(ROOT, "deploy/island/docker-compose.yml"));
	assert.match(compose, /turncreds-server:/);
	assert.match(compose, /127\.0\.0\.1:8090:8090/);
	assert.match(compose, /mem_limit: 32m/);
	assert.match(compose, /turncreds\.env/);
	// Живая проверка (прод, run #36): context: ../../agent (относительно
	// $ISLAND_DST — постоянной папки острова, НЕ временного git-клона) не
	// существует — "unable to prepare context: path /opt/agent not found".
	// agent-src — локальная подпапка $ISLAND_DST, которую deploy-env.sh сам
	// синхронизирует из клона на каждый деплой (см. ниже).
	assert.match(compose, /context:\s*\.\/agent-src/);
	// Dockerfile внутри context. «../» снаружи context Buildx 0.38 не читает
	// (прод, run 364): Compose даёт fs.read только на сам context.
	assert.match(compose, /dockerfile:\s*turncreds-server\.Dockerfile/);
	assert.equal(/dockerfile:\s*\.\.\/turncreds-server\.Dockerfile/.test(compose), false);
	assert.ok(existsSync(join(ROOT, "deploy/island/turncreds-server.Dockerfile")));
	assert.ok(existsSync(join(ROOT, "agent/cmd/turncreds-server/main.go")));
	const deployForAgentSrc = read(join(ROOT, "scripts/deploy-env.sh"));
	assert.match(deployForAgentSrc, /rsync -a --omit-dir-times --delete --exclude '\.git' "\$ROOT\/agent\/" "\$ISLAND_DST\/agent-src\/"/);
	assert.match(deployForAgentSrc, /install -m 644 "\$ISLAND_DST\/turncreds-server\.Dockerfile" "\$ISLAND_DST\/agent-src\/turncreds-server\.Dockerfile"/);
	const gi = read(join(ROOT, ".gitignore"));
	assert.match(gi, /deploy\/island\/turncreds\.env/);
	assert.equal(existsSync(join(ROOT, "deploy/island/turncreds.env")), false);
});

test("Forgejo ci.yml: раннер ugolok, без dev/prod, ci-check.sh внутри контейнера", () => {
	const fCi = read(join(ROOT, ".forgejo/workflows/ci.yml"));
	assert.match(fCi, /runs-on:\s*ugolok/);
	assert.match(fCi, /pull_request/);
	assert.match(fCi, /branches:\s*\[main\]/);
	assert.equal(/branches:\s*\[[^\]]*\bdev\b/.test(fCi), false, "push в dev не должен триггерить ci.yml — проверка уже в деплое");
	assert.equal(/branches:\s*\[[^\]]*\bprod\b/.test(fCi), false, "push в prod не должен триггерить ci.yml — проверка уже в деплое");
	assert.equal(fCi.includes("actions/checkout"), false);
	assert.equal(fCi.includes("actions/setup-node"), false);
	assert.match(fCi, /git\.ugolok\.tech/);
	assert.match(fCi, /node:22-bookworm/);
	assert.match(fCi, /bash scripts\/ci-check\.sh/);
});

test("Forgejo release.yml: решение этапа 5 принято — файл удалён, не оставлен нерабочей заглушкой", () => {
	// TZ-cicd-hardening, этап 2.5, откладывал решение до этапа 5: "не
	// удалять" до выбора архитектуры канала релиза. Решение принято
	// (TZ-release-pipeline) — self-hosted раннер "ugolok" физически не
	// может собрать Android/Tauri (2 ГБ RAM), весь релиз теперь целиком
	// на GitHub Actions (.github/workflows/release.yml), публикация в
	// Forgejo Releases идёт через REST API, а не параллельный Forgejo-job.
	// Нерабочая заглушка больше не нужна и не должна возвращаться.
	assert.equal(existsSync(join(ROOT, ".forgejo/workflows/release.yml")), false);
});

test("package.json — engines node>=22, allowScripts зафиксирован, version синхронен с текущим релизным тегом", () => {
	// До этого version был намеренно отколот от релизных тегов vX.Y.Z (пинг
	// "1.0.0"), но на этапе, когда приложение ещё не стабильно, "1.0" вводит
	// в заблуждение. Теперь version обновляется вручную при каждом
	// scripts/cut-release.sh — вместе с номером, который показан в футере
	// стартового экрана (src/ui/screens/unlock.jsx).
	const pkg = JSON.parse(read(join(ROOT, "package.json")));
	assert.equal(pkg.engines?.node, ">=22");
	assert.equal(typeof pkg.allowScripts, "object");
	assert.equal(pkg.allowScripts.fsevents, false);
	assert.equal(pkg.version, "0.0.49");
});
