// Подписанный config (docs/config.md): настоящая сборка в Chrome с тестовыми ключами, отказы подмешиваются
// на лету — подмена, просрочка, откат версии, мёртвый origin и зеркало, выключенный WebCrypto Ed25519.
// Ключи живут только в памяти теста (в сборку уходят публичные).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { expect } from "playwright/test";
import { startStack, register, openDiagnostics } from "./stack.mjs";
import { makeKey } from "../helpers/signing.js";
import { buildSignedText } from "../../scripts/sign-config.mjs";

const BASE = Number(process.env.E2E_RELAY_PORT || 17777);
const MIRROR_PORT = BASE + 30;
const MIRROR_URL = `http://127.0.0.1:${MIRROR_PORT}/config.signed.json`;
const DAY = 86400;
const key = makeKey("primary");
const stranger = makeKey("primary");
const keyList = [{ role: "primary", pub: key.pubHex }];

const nowSec = () => Math.floor(Date.now() / 1000);
function signed({ seq = 5, offsetIssued = -3600, ttl = 60 * DAY, audience = "127.0.0.1", signer = key, config = { instanceName: "e2e" } } = {}) {
	const issuedAt = nowSec() + offsetIssued;
	return buildSignedText({ format: 1, audience, seq, issuedAt, expiresAt: issuedAt + ttl, config, configMirrors: [], revokedKids: [] }, signer.privateKey).text;
}
const tamper = (text) => {
	const env = JSON.parse(text);
	const i = Math.floor(env.payload.length / 2);
	env.payload = env.payload.slice(0, i) + (env.payload[i] === "A" ? "B" : "A") + env.payload.slice(i + 1);
	return JSON.stringify(env);
};

// Блок «Configuration» в «Диагностике» после входа.
async function configBlock(page, name) {
	await register(page, name);
	await openDiagnostics(page);
	await page.getByText("Configuration", { exact: true }).waitFor();
}
const versionRow = (page) => page.locator("tr", { hasText: /^Version\s*\d+$/ });
const sourceRow = (page) => page.locator("tr", { hasText: /^Source/ });
const readCache = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("ugolok.signedConfig.v1") || "null"));

describe("подписанный config, режим «переходный»", () => {
	let stack;
	let mirror;
	before(async () => {
		stack = await startStack({ configKeys: keyList, configMirrors: [MIRROR_URL] });
		mirror = await stack.startMirror(null, MIRROR_PORT);
	});
	after(async () => {
		await stack?.stop();
	});
	const setOrigin = (text) => stack.writeOutFile("config.signed.json", text);

	test("верная подпись со своего сайта: версия, источник, ключ в «Диагностике»", async () => {
		setOrigin(signed({ seq: 5 }));
		mirror.state.body = null;
		const page = await stack.newDevice("ok");
		await configBlock(page, "ok1");
		await expect(page.getByText("Signature verified")).toBeVisible();
		await expect(versionRow(page)).toContainText("5");
		await expect(sourceRow(page)).toContainText("This site");
		await expect(page.getByRole("row", { name: /^Key [0-9a-f]{8}$/ })).toContainText(key.kid);
		assert.equal((await readCache(page)).seq, 5);
		assert.deepEqual(stack.pageErrors, []);
	});

	test("подменённый файл на своём сайте отвергается, берётся верный с зеркала", async () => {
		setOrigin(tamper(signed({ seq: 6 })));
		mirror.state.body = signed({ seq: 6 });
		const page = await stack.newDevice("tamper");
		await configBlock(page, "tamper1");
		await expect(sourceRow(page)).toContainText("Mirror");
		await expect(versionRow(page)).toContainText("6");
		assert.equal((await readCache(page)).seq, 6);
	});

	test("подпись чужим ключом и чужая аудитория не принимаются нигде — config не применяется, приложение живёт", async () => {
		setOrigin(signed({ seq: 7, signer: stranger }));
		mirror.state.body = signed({ seq: 7, audience: "evil.example" });
		const page = await stack.newDevice("stranger");
		await configBlock(page, "stranger1");
		await expect(page.getByText("Signature verified")).toHaveCount(0);
		assert.equal(await readCache(page), null);
		assert.deepEqual(stack.pageErrors, []);
	});

	test("просрочен дольше льготных 30 дней — не принимается; в льготном периоде — принимается с пометкой", async () => {
		mirror.state.body = null;
		setOrigin(signed({ seq: 8, offsetIssued: -100 * DAY, ttl: 60 * DAY })); // истёк 40 дней назад
		const dead = await stack.newDevice("expired");
		await configBlock(dead, "expired1");
		await expect(dead.getByText("Signature verified")).toHaveCount(0);
		assert.equal(await readCache(dead), null);

		setOrigin(signed({ seq: 8, offsetIssued: -80 * DAY, ttl: 60 * DAY })); // истёк 20 дней назад
		const grace = await stack.newDevice("grace");
		await configBlock(grace, "grace1");
		await expect(grace.getByText("Signature expired, grace period")).toBeVisible();
		await expect(versionRow(grace)).toContainText("8");
	});

	test("откат версии: после seq 9 файл с seq 8 не принимается, остаётся 9", async () => {
		mirror.state.body = null;
		setOrigin(signed({ seq: 9 }));
		const page = await stack.newDevice("rollback");
		await configBlock(page, "rollback1");
		await expect(versionRow(page)).toContainText("9");
		// «Злоумышленник» подсовывает старый, но корректно подписанный файл; ручное обновление не должно его принять.
		setOrigin(signed({ seq: 8 }));
		await page.getByRole("button", { name: "Update configuration" }).click();
		await expect(page.getByRole("button", { name: "Update configuration" })).toBeEnabled();
		assert.equal((await readCache(page)).seq, 9);
		await expect(versionRow(page)).toContainText("9");
	});

	test("свой сайт и зеркало недоступны: работает последняя сохранённая копия", async () => {
		setOrigin(signed({ seq: 10 }));
		mirror.state.body = null;
		const page = await stack.newDevice("cache");
		await configBlock(page, "cache1");
		await expect(versionRow(page)).toContainText("10");
		// обе точки мертвы (origin — битый файл, зеркало — молчит), копия остаётся
		setOrigin("not json at all");
		mirror.state.body = { hang: true };
		await page.getByRole("button", { name: "Update configuration" }).click();
		await expect(page.getByText("Could not update, using the saved copy")).toBeVisible({ timeout: 15_000 });
		await expect(sourceRow(page)).toContainText("Saved copy");
		await expect(versionRow(page)).toContainText("10");
		assert.equal((await readCache(page)).seq, 10);
	});

	test("WebCrypto без Ed25519 (старый браузер): проверка идёт запасной библиотекой", async () => {
		mirror.state.body = null;
		setOrigin(signed({ seq: 11 }));
		const initScript = () => {
			const orig = SubtleCrypto.prototype.importKey;
			SubtleCrypto.prototype.importKey = function (format, keyData, algo, ...rest) {
				const name = typeof algo === "string" ? algo : algo?.name;
				if (name && name.toLowerCase() === "ed25519") return Promise.reject(new DOMException("Ed25519 is not supported", "NotSupportedError"));
				return orig.call(this, format, keyData, algo, ...rest);
			};
		};
		const page = await stack.newDevice("no-ed25519", { initScript });
		await configBlock(page, "noed1");
		await expect(page.getByText("Signature verified")).toBeVisible();
		await expect(versionRow(page)).toContainText("11");
		assert.deepEqual(stack.pageErrors, []);
	});

	test("без подписанного файла (404 везде) в переходном режиме работает обычный config.json", async () => {
		mirror.state.body = null;
		setOrigin("");
		stack.writeOutFile("config.signed.json", "");
		stack.writeOutFile("config.json", JSON.stringify({ instanceName: "flat" }));
		const page = await stack.newDevice("flat");
		await configBlock(page, "flat1");
		await expect(page.getByText("Unsigned file (transition mode)")).toBeVisible();
	});
});

describe("подписанный config, режим «строгий»", () => {
	let stack;
	before(async () => {
		stack = await startStack({ configKeys: keyList, configMode: "strict" });
		stack.writeOutFile("config.json", JSON.stringify({ instanceName: "flat" }));
	});
	after(async () => {
		await stack?.stop();
	});

	test("плоский config.json игнорируется, подписанный применяется", async () => {
		const page = await stack.newDevice("strict-none");
		await configBlock(page, "strict1");
		await expect(page.getByText("Unsigned file (transition mode)")).toHaveCount(0);
		await expect(page.getByText("Signature verified")).toHaveCount(0);

		stack.writeOutFile("config.signed.json", signed({ seq: 3 }));
		const ok = await stack.newDevice("strict-ok");
		await configBlock(ok, "strict2");
		await expect(ok.getByText("Signature verified")).toBeVisible();
		await expect(versionRow(ok)).toContainText("3");
		assert.deepEqual(stack.pageErrors, []);
	});
});
