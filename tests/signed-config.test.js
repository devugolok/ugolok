import { test } from "node:test";
import assert from "node:assert/strict";
import { b64urlDecode, b64urlEncode, kidOf, signingBytes, verifyEd25519, verifySignedConfig, parseEnvelope } from "../src/domain/settings/signed-config.js";
import { parseConfigKeys } from "../src/domain/settings/config-keys.js";
import { NOW, clientKeys, makeKey, signText, tamper } from "./helpers/signing.js";

const primary = makeKey("primary");
const backup = makeKey("backup");
const keys = clientKeys(primary, backup);
const opts = { keys, now: NOW, audience: "ugolok.tech" };

test("base64url: круг, мусор отвергается", () => {
	const bytes = new Uint8Array([0, 250, 251, 252, 253, 254, 255, 1]);
	assert.deepEqual([...b64urlDecode(b64urlEncode(bytes))], [...bytes]);
	assert.throws(() => b64urlDecode("a+b/"));
	assert.throws(() => b64urlDecode("ab=="));
	assert.throws(() => b64urlDecode("a"));
});

test("валидная подпись primary / backup / обе", async () => {
	const a = await verifySignedConfig(signText(primary), opts);
	assert.equal(a.ok, true);
	assert.equal(a.meta.kid, primary.kid);
	assert.equal(a.meta.signedByBackup, false);
	assert.equal(a.config.instanceName, "ugolok.tech");
	const b = await verifySignedConfig(signText(backup), opts);
	assert.equal(b.ok, true);
	assert.equal(b.meta.signedByBackup, true);
	// две подписи в одном конверте
	const env = JSON.parse(signText(primary));
	env.sigs.push(JSON.parse(signText(backup)).sigs[0]);
	const both = await verifySignedConfig(JSON.stringify(env), opts);
	assert.equal(both.ok, true);
	assert.deepEqual(both.meta.kids.sort(), [primary.kid, backup.kid].sort());
});

test("изменён байт payload → bad-sig (или bad-format, если сломан JSON)", async () => {
	const res = await verifySignedConfig(tamper(signText(primary)), opts);
	assert.equal(res.ok, false);
	assert.ok(res.reason === "bad-sig" || res.reason === "bad-format", res.reason);
	// чужой ключ
	const stranger = makeKey("primary");
	assert.equal((await verifySignedConfig(signText(stranger), opts)).reason, "no-key");
	// kid совпал, подпись чужая
	const env = JSON.parse(signText(stranger));
	env.sigs[0].kid = primary.kid;
	assert.equal((await verifySignedConfig(JSON.stringify(env), opts)).reason, "bad-sig");
});

test("audience: test-конфиг не годится для prod", async () => {
	const text = signText(primary, { audience: "test.ugolok.tech" });
	assert.equal((await verifySignedConfig(text, opts)).reason, "audience");
	assert.equal((await verifySignedConfig(text, { ...opts, audience: "test.ugolok.tech" })).ok, true);
});

test("срок: действует, grace (stale), за grace — expired", async () => {
	const exp = Math.floor(NOW / 1000) - 10 * 86400; // истёк 10 суток назад
	const text = signText(primary, { issuedAt: exp - 60 * 86400, expiresAt: exp });
	const stale = await verifySignedConfig(text, opts);
	assert.equal(stale.ok, true);
	assert.equal(stale.meta.stale, true);
	const far = signText(primary, { issuedAt: exp - 200 * 86400, expiresAt: exp - 100 * 86400 });
	assert.equal((await verifySignedConfig(far, opts)).reason, "expired");
	assert.equal((await verifySignedConfig(signText(primary), opts)).meta.stale, false);
});

test("seq: откат отвергается, равный seq допустим", async () => {
	assert.equal((await verifySignedConfig(signText(primary, { seq: 4 }), { ...opts, lastSeq: 5 })).reason, "rollback");
	assert.equal((await verifySignedConfig(signText(primary, { seq: 5 }), { ...opts, lastSeq: 5 })).ok, true);
	assert.equal((await verifySignedConfig(signText(primary, { seq: 6 }), { ...opts, lastSeq: 5 })).ok, true);
});

test("issuedAt далеко в будущем → too-new", async () => {
	const t = Math.floor(NOW / 1000) + 3 * 86400;
	assert.equal((await verifySignedConfig(signText(primary, { issuedAt: t, expiresAt: t + 86400 }), opts)).reason, "too-new");
});

test("отозванный ключ не принимается", async () => {
	const res = await verifySignedConfig(signText(primary), { ...opts, revoked: [primary.kid] });
	assert.equal(res.ok, false);
	assert.equal(res.reason, "no-key");
	assert.equal((await verifySignedConfig(signText(backup), { ...opts, revoked: [primary.kid] })).ok, true);
});

test("мусор вместо конверта/JSON/base64", async () => {
	for (const bad of ["", "not json", "{}", "[]", "<html>captive</html>", JSON.stringify({ v: 2, payload: "x", sigs: [] }), JSON.stringify({ v: 1, payload: "!!!", sigs: [{ kid: primary.kid, alg: "Ed25519", sig: "AAAA" }] })]) {
		const res = await verifySignedConfig(bad, opts);
		assert.equal(res.ok, false, bad);
		assert.equal(res.reason, "bad-format", bad);
	}
	assert.equal(parseEnvelope("x".repeat(70000)), null);
	// подпись не того алгоритма игнорируется
	const env = JSON.parse(signText(primary));
	env.sigs[0].alg = "RSA";
	assert.equal(parseEnvelope(JSON.stringify(env)), null);
});

test("payload с неверными полями → bad-format", async () => {
	assert.equal((await verifySignedConfig(signText(primary, { format: 2 }), opts)).reason, "bad-format");
	assert.equal((await verifySignedConfig(signText(primary, { config: [] }), opts)).reason, "bad-format");
	assert.equal((await verifySignedConfig(signText(primary, { seq: -1 }), opts)).reason, "bad-format");
	assert.equal((await verifySignedConfig(signText(primary, { expiresAt: 1 }), opts)).reason, "bad-format");
});

test("зеркала из payload: только https, без дублей, не больше 5", async () => {
	const res = await verifySignedConfig(
		signText(primary, { configMirrors: ["https://a.example/c.json", "http://bad.example/c.json", "https://a.example/c.json", "javascript:1", ...Array.from({ length: 8 }, (_, i) => `https://m${i}.example/c.json`)] }),
		opts,
	);
	assert.equal(res.ok, true);
	assert.equal(res.meta.mirrors.length, 5);
	assert.ok(res.meta.mirrors.every((u) => u.startsWith("https://")));
});

test("Ed25519: WebCrypto и noble дают одинаковый ответ на одних векторах", async () => {
	const msgBytes = signingBytes(new TextEncoder().encode('{"a":1}'));
	const env = JSON.parse(signText(primary));
	const sig = b64urlDecode(env.sigs[0].sig);
	const payloadMsg = signingBytes(b64urlDecode(env.payload));
	for (const forceNoble of [false, true]) {
		assert.equal(await verifyEd25519(primary.pub, sig, payloadMsg, { forceNoble }), true, `forceNoble=${forceNoble}`);
		assert.equal(await verifyEd25519(primary.pub, sig, msgBytes, { forceNoble }), false);
		assert.equal(await verifyEd25519(backup.pub, sig, payloadMsg, { forceNoble }), false);
		const bad = new Uint8Array(sig);
		bad[3] ^= 1;
		assert.equal(await verifyEd25519(primary.pub, bad, payloadMsg, { forceNoble }), false);
	}
});

test("WebCrypto отключён или бросает — проверка идёт через noble", async () => {
	const text = signText(primary);
	const broken = { importKey: async () => { throw new DOMException("no", "NotSupportedError"); }, verify: async () => { throw new Error("no"); } };
	assert.equal((await verifySignedConfig(text, { ...opts, subtle: broken })).ok, true);
	assert.equal((await verifySignedConfig(tamper(signText(primary)), { ...opts, subtle: broken })).ok, false);
	const saved = Object.getOwnPropertyDescriptor(globalThis, "crypto");
	try {
		Object.defineProperty(globalThis, "crypto", { value: { subtle: undefined }, configurable: true });
		assert.equal((await verifySignedConfig(text, { ...opts, subtle: undefined })).ok, true);
	} finally {
		if (saved) Object.defineProperty(globalThis, "crypto", saved);
	}
});

test("parseConfigKeys: placeholder и мусор игнорируются, kid — от sha256", () => {
	const parsed = parseConfigKeys([
		{ name: "primary", role: "primary", pub: primary.pubHex },
		{ name: "backup", role: "backup", pub: "00".repeat(32), placeholder: true },
		{ role: "backup", pub: "zz" },
		{ role: "backup", pub: "ab" },
		{ role: "backup", pub: primary.pubHex },
		null,
	]);
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0].kid, primary.kid);
	assert.equal(kidOf(primary.pub), primary.kid);
	assert.deepEqual(parseConfigKeys(undefined), []);
});
