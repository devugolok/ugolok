import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cmdKeygen, cmdSign, cmdVerify, decodePayload, parseDuration, main } from "../scripts/sign-config.mjs";
import { verifySignedConfig } from "../src/domain/settings/signed-config.js";
import { parseConfigKeys } from "../src/domain/settings/config-keys.js";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const quiet = () => {};

function tmp() {
	return mkdtempSync(join(tmpdir(), "ugolok-sign-"));
}

test("parseDuration", () => {
	assert.equal(parseDuration("60d"), 60 * 86400);
	assert.equal(parseDuration("12h"), 12 * 3600);
	assert.throws(() => parseDuration("abc"));
	assert.throws(() => parseDuration("0d"));
});

test("keygen → sign → verify; seq растёт; права 0600; клиентский код принимает", async () => {
	const dir = tmp();
	try {
		const keysFile = join(dir, "config-keys.json");
		writeFileSync(keysFile, JSON.stringify({ keys: [{ name: "primary", role: "primary", pub: "00".repeat(32), placeholder: true }], mirrors: [] }));
		const entry = cmdKeygen({ name: "primary", out: join(dir, "keys"), register: keysFile }, quiet);
		const keyFile = join(dir, "keys", "ugolok-config-primary.key.pem");
		assert.equal(statSync(keyFile).mode & 0o777, 0o600);
		assert.match(readFileSync(keyFile, "utf8"), /BEGIN PRIVATE KEY/);
		const reg = JSON.parse(readFileSync(keysFile, "utf8"));
		assert.equal(reg.keys.length, 1);
		assert.equal(reg.keys[0].kid, entry.kid);
		assert.equal(reg.keys[0].placeholder, undefined);
		// повторный keygen не перезаписывает
		assert.throws(() => cmdKeygen({ name: "primary", out: join(dir, "keys") }, quiet), /не перезаписываю/);

		const input = join(dir, "config.json");
		writeFileSync(input, JSON.stringify({ instanceName: "ugolok.tech", relays: ["wss://relay.ugolok.tech"] }));
		const out = join(dir, "config.signed.json");
		const now = Date.UTC(2026, 9, 27);
		cmdSign({ key: keyFile, in: input, audience: "ugolok.tech", out, ttl: "60d" }, quiet, now);
		assert.equal(decodePayload(readFileSync(out, "utf8")).seq, 1);
		cmdSign({ key: keyFile, in: input, audience: "ugolok.tech", out, ttl: "60d" }, quiet, now + 1000);
		const payload = decodePayload(readFileSync(out, "utf8"));
		assert.equal(payload.seq, 2);
		assert.equal(payload.expiresAt - payload.issuedAt, 60 * 86400);
		// seq меньше прежнего — отказ
		assert.throws(() => cmdSign({ key: keyFile, in: input, audience: "ugolok.tech", out, seq: "1" }, quiet, now), /откат/);

		// клиентская проверка тем же кодом
		const keys = parseConfigKeys(reg.keys);
		const res = await verifySignedConfig(readFileSync(out, "utf8"), { keys, now, audience: "ugolok.tech" });
		assert.equal(res.ok, true);
		assert.equal(res.config.instanceName, "ugolok.tech");

		const lines = [];
		assert.equal(await cmdVerify({ _: ["verify", out], keys: keysFile, audience: "ugolok.tech" }, (l) => lines.push(l), now), 0);
		assert.match(lines.join("\n"), /^OK:/);
		// не тот audience
		assert.equal(await cmdVerify({ _: ["verify", out], keys: keysFile, audience: "test.ugolok.tech" }, quiet, now), 1);
		// почти истёк: 55 дней спустя — предупреждение (код 0), 59.5 — ошибка (3)
		assert.equal(await cmdVerify({ _: ["verify", out], keys: keysFile }, quiet, now + 50 * 86400 * 1000), 0);
		assert.equal(await cmdVerify({ _: ["verify", out], keys: keysFile }, quiet, now + 59 * 86400 * 1000), 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("keygen отказывается писать ключ внутрь репозитория", () => {
	assert.throws(() => cmdKeygen({ name: "backup", out: join(REPO, "deploy", "oops-keys") }, quiet), /внутри репозитория/);
	assert.equal(existsSync(join(REPO, "deploy", "oops-keys")), false);
});

test("verify без настоящих ключей (только placeholder) не проходит", async () => {
	const dir = tmp();
	try {
		const out = join(dir, "x.json");
		writeFileSync(out, "{}");
		assert.equal(await cmdVerify({ _: ["verify", out], keys: join(REPO, "deploy", "config-keys.json") }, quiet), 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("main: неизвестная команда и ошибки дают ненулевой код", async () => {
	assert.equal(await main([], quiet), 2);
	const prev = console.error;
	console.error = quiet;
	try {
		assert.equal(await main(["sign"], quiet), 2);
	} finally {
		console.error = prev;
	}
});

test("парольная фраза: ключ зашифрован и без неё не читается", () => {
	const dir = tmp();
	try {
		process.env.TEST_SIGN_PASS = "корова-123";
		cmdKeygen({ name: "backup", out: join(dir, "k"), "passphrase-env": "TEST_SIGN_PASS" }, quiet);
		const pem = readFileSync(join(dir, "k", "ugolok-config-backup.key.pem"), "utf8");
		assert.match(pem, /ENCRYPTED PRIVATE KEY/);
		const input = join(dir, "c.json");
		writeFileSync(input, "{}");
		assert.throws(() => cmdSign({ key: join(dir, "k", "ugolok-config-backup.key.pem"), in: input, audience: "a", out: join(dir, "o.json") }, quiet));
		cmdSign({ key: join(dir, "k", "ugolok-config-backup.key.pem"), in: input, audience: "a", out: join(dir, "o.json"), "passphrase-env": "TEST_SIGN_PASS" }, quiet);
		assert.ok(existsSync(join(dir, "o.json")));
	} finally {
		delete process.env.TEST_SIGN_PASS;
		rmSync(dir, { recursive: true, force: true });
	}
});
