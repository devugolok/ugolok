import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSignedText } from "../scripts/sign-config.mjs";
import { makeKey } from "./helpers/signing.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const deploySh = readFileSync(join(ROOT, "scripts/deploy-env.sh"), "utf8");
const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));

// Достаём из deploy-env.sh то, что он реально пишет в dist/config.json, и сравниваем с шаблоном, который подписывает владелец.
function inlineConfig(env, dir) {
	const m = /node -e "\n([\s\S]*?)\n"\n/.exec(deploySh);
	assert.ok(m, "в deploy-env.sh не найден node -e, пишущий config.json");
	const code = m[1].replaceAll('\\"', '"').replaceAll("\\\\n", "\\n").replace('"/ice.json"', JSON.stringify(join(dir, "ice.json")));
	const ice = /^ICE_JSON='(.*)'$/m.exec(deploySh)[1];
	const branch = env === "test" ? /if \[\[ "\$ENV" == "test" \]\]; then([\s\S]*?)else/ : /else([\s\S]*?)fi/;
	const section = branch.exec(deploySh.slice(deploySh.indexOf('if [[ "$ENV" == "test" ]]; then')))[1];
	const relays = /RELAY_JSON='(.*)'/.exec(section)[1];
	const blossom = /BLOSSOM_JSON='(.*)'/.exec(section)[1];
	writeFileSync(join(dir, "ice.json"), ice);
	mkdirSync(join(dir, "dist"), { recursive: true });
	const r = spawnSync("node", ["-e", code], { cwd: dir, env: { ...process.env, BUILD_DEFAULT_RELAYS: relays, BUILD_DEFAULT_BLOSSOM_SERVERS: blossom, UGOLK_INSTANCE: env }, encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	return JSON.parse(readFileSync(join(dir, "dist/config.json"), "utf8"));
}

for (const env of ["test", "prod"]) {
	test(`deploy/config.${env}.json совпадает с тем, что deploy-env.sh пишет в dist/config.json`, () => {
		const dir = mkdtempSync(join(tmpdir(), "ugolok-dc-"));
		try {
			assert.deepEqual(readJson(`deploy/config.${env}.json`), inlineConfig(env, dir));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

// Блок deploy-env.sh, который проверяет и кладёт config.signed.json.
function signedBlock() {
	const i = deploySh.indexOf('signed="deploy/config.${UGOLK_INSTANCE}.signed.json"');
	const j = deploySh.indexOf("\nfi'\n", i);
	assert.ok(i > 0 && j > i, "блок подписанного config не найден в deploy-env.sh");
	return deploySh.slice(i, j + 3);
}

function runBlock({ instance = "prod", mode, signedText, distConfig, withKeys = true }) {
	const dir = mkdtempSync(join(tmpdir(), "ugolok-blk-"));
	symlinkSync(join(ROOT, "scripts"), join(dir, "scripts"));
	mkdirSync(join(dir, "dist"));
	mkdirSync(join(dir, "deploy"));
	writeFileSync(join(dir, "dist/config.json"), JSON.stringify(distConfig));
	if (signedText) writeFileSync(join(dir, `deploy/config.${instance}.signed.json`), signedText);
	const env = { ...process.env, UGOLK_INSTANCE: instance, CONFIG_SIGNED: mode };
	delete env.UGOLOK_CONFIG_KEYS;
	if (withKeys) {
		writeFileSync(join(dir, "keys.json"), JSON.stringify({ keys: [{ name: "primary", role: "primary", pub: withKeys.pubHex }] }));
		env.UGOLOK_CONFIG_KEYS = join(dir, "keys.json");
	}
	const r = spawnSync("bash", ["-c", `set -euo pipefail\n${signedBlock()}`], { cwd: dir, env, encoding: "utf8" });
	const out = { status: r.status, stderr: r.stderr, stdout: r.stdout, copied: existsSync(join(dir, "dist/config.signed.json")) };
	rmSync(dir, { recursive: true, force: true });
	return out;
}

const key = makeKey("primary");
const cfg = readJson("deploy/config.prod.json");
function sign(config, audience = "ugolok.tech") {
	const now = Math.floor(Date.now() / 1000);
	return buildSignedText({ format: 1, audience, seq: 1, issuedAt: now - 60, expiresAt: now + 60 * 86400, config, configMirrors: [], revokedKids: [] }, key.privateKey).text;
}

test("deploy-env: годная подпись, совпадающая с dist/config.json → config.signed.json выложен", () => {
	const r = runBlock({ mode: "optional", signedText: sign(cfg), distConfig: cfg, withKeys: key });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.copied, true);
});

test("deploy-env: подпись не совпадает с config.json → optional предупреждает и не выкладывает, required падает", () => {
	const drift = { ...cfg, relays: ["wss://other.example"] };
	const a = runBlock({ mode: "optional", signedText: sign(cfg), distConfig: drift, withKeys: key });
	assert.equal(a.status, 0);
	assert.equal(a.copied, false);
	assert.match(a.stderr, /ПРЕДУПРЕЖДЕНИЕ/);
	const b = runBlock({ mode: "required", signedText: sign(cfg), distConfig: drift, withKeys: key });
	assert.equal(b.status, 1);
});

test("deploy-env: чужой audience (test-подпись на prod) отвергается", () => {
	const r = runBlock({ mode: "required", signedText: sign(cfg, "test.ugolok.tech"), distConfig: cfg, withKeys: key });
	assert.equal(r.status, 1);
	assert.equal(r.copied, false);
});

test("deploy-env: файла нет — optional ничего не делает, required падает; заглушки вместо ключей — не годится", () => {
	assert.equal(runBlock({ mode: "optional", distConfig: cfg, withKeys: key }).status, 0);
	assert.equal(runBlock({ mode: "optional", distConfig: cfg, withKeys: key }).copied, false);
	assert.equal(runBlock({ mode: "required", distConfig: cfg, withKeys: key }).status, 1);
	const placeholder = runBlock({ mode: "optional", signedText: sign(cfg), distConfig: cfg, withKeys: false });
	assert.equal(placeholder.copied, false);
});

test("в отслеживаемых файлах репозитория нет приватных ключей", () => {
	const r = spawnSync("git", ["grep", "-l", "-E", "BEGIN (ENCRYPTED |EC |RSA |OPENSSH )?PRIVATE KEY", "--", ".", ":!tests", ":!scripts/sign-config.mjs", ":!scripts/ci-check.sh", ":!docs"], { cwd: ROOT, encoding: "utf8" });
	if (r.status === 128 || r.error) return; // не git-репозиторий
	assert.equal(r.stdout.trim(), "", `найден приватный ключ: ${r.stdout}`);
});

// scripts/check-config-signed.sh (шаг CI) на временном git-репозитории.
function runCheck({ files = {}, signedProd, ttlDays = 60, template = cfg }) {
	const dir = mkdtempSync(join(tmpdir(), "ugolok-chk-"));
	try {
		symlinkSync(join(ROOT, "scripts"), join(dir, "scripts"));
		mkdirSync(join(dir, "deploy"));
		writeFileSync(join(dir, "deploy/config.prod.json"), JSON.stringify(template));
		writeFileSync(join(dir, "deploy/config-keys.json"), JSON.stringify({ keys: [{ name: "primary", role: "primary", pub: key.pubHex }], mirrors: [] }));
		for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
		if (signedProd) {
			const now = Math.floor(Date.now() / 1000);
			const text = buildSignedText({ format: 1, audience: "ugolok.tech", seq: 1, issuedAt: now - 60, expiresAt: now - 60 + ttlDays * 86400, config: cfg, configMirrors: [], revokedKids: [] }, key.privateKey).text;
			writeFileSync(join(dir, "deploy/config.prod.signed.json"), text);
		}
		spawnSync("git", ["init", "-q"], { cwd: dir });
		spawnSync("git", ["add", "-A"], { cwd: dir });
		const env = { ...process.env, SIGN_CONFIG_ROOT: dir, UGOLOK_CONFIG_KEYS: join(dir, "deploy/config-keys.json") };
		return spawnSync("bash", [join(ROOT, "scripts/check-config-signed.sh")], { cwd: dir, env, encoding: "utf8" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("check-config-signed: чистое дерево без подписанных файлов — ок", () => {
	assert.equal(runCheck({}).status, 0);
});

test("check-config-signed: приватный ключ в отслеживаемом файле — провал", () => {
	const r = runCheck({ files: { "oops.txt": "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n" } });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /ПРИВАТНЫЙ КЛЮЧ/);
});

test("check-config-signed: годная подпись — ок; истекает меньше чем через 3 суток — провал; предупреждение за 14", () => {
	assert.equal(runCheck({ signedProd: true }).status, 0);
	const soon = runCheck({ signedProd: true, ttlDays: 2 });
	assert.equal(soon.status, 1);
	const warn = runCheck({ signedProd: true, ttlDays: 10 });
	assert.equal(warn.status, 0);
	assert.match(warn.stdout, /ВНИМАНИЕ/);
});

test("check-config-signed: подпись не совпадает с шаблоном deploy/config.prod.json — провал", () => {
	const r = runCheck({ signedProd: true, template: { ...cfg, relays: ["wss://other.example"] } });
	assert.equal(r.status, 1);
});
