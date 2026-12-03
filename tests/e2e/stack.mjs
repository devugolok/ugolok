// Сквозные тесты (E2E, frontend-guide.md §4): настоящая сборка приложения в настоящем Chrome
// против тестового relay из харнесса (tests/harness/fake-relay.js через ws-bridge).
//
// Не входят в npm test и CI: один runner на VPS, Chrome там нет (см. tests/cicd-scripts.test.js).
// Запуск перед релизом на машине разработчика: npm run test:e2e.
//
// Сборка — во временный каталог, relay — на своём порту (E2E_RELAY_PORT, по умолчанию 17777),
// чтобы не задеть локальный остров (strfry на 7777) и обычный dist/.
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import net from "node:net";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build, preview } from "vite";
import { npubEncode } from "nostr-tools/nip19";
import { bytesToHex } from "@noble/hashes/utils.js";
import { mnemonicToPrivateKey } from "../../src/core/crypto/mnemonic.js";
import { getPublicKey } from "../../src/core/crypto/keys.js";
import { createFakeRelay } from "../harness/fake-relay.js";
import { createWsBridge } from "../harness/ws-bridge.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RELAY_PORT = Number(process.env.E2E_RELAY_PORT || 17777);

function chromePath() {
	if (process.env.E2E_CHROME) return process.env.E2E_CHROME;
	for (const p of ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"]) {
		if (existsSync(p)) return p;
	}
	return undefined; // браузер Playwright, если установлен (npx playwright install chromium)
}

// Параметры нужны сценариям отказов (failover.test.mjs, signed-config.test.mjs):
//   logicalRelayPort — канонический адрес relay в сборке (по умолчанию тот же, где слушает мост);
//   bridgePorts      — на каких портах поднять мосты к ОДНОМУ fake-relay (по умолчанию [RELAY_PORT]);
//   blackHolePort    — TCP-порт, который принимает соединение и молчит (сеть «съедает» пакеты);
//   configKeys       — тестовые публичные ключи подписи config → BUILD_CONFIG_KEYS (подписанный слой включён);
//   configMirrors    — адреса зеркал config.signed.json → BUILD_CONFIG_MIRRORS;
//   configMode       — "strict" | "transitional" → CONFIG_SIGNED_MODE.
// Файлы config.json / config.signed.json кладутся в каталог сборки уже после build (stack.writeOutFile),
// preview отдаёт их с диска, так что между шагами сценария их можно менять.
const BUILD_ENV_KEYS = ["BUILD_DEFAULT_RELAYS", "BUILD_BOOTSTRAP_RELAYS", "BUILD_DEFAULT_BLOSSOM_SERVERS", "BUILD_CONFIG_KEYS", "BUILD_CONFIG_MIRRORS", "CONFIG_SIGNED_MODE"];

export async function startStack(options = {}) {
	const outDir = mkdtempSync(path.join(tmpdir(), "ugolok-e2e-"));
	const bridgePorts = options.bridgePorts ?? [RELAY_PORT];
	const logicalPort = options.logicalRelayPort ?? RELAY_PORT;
	const savedEnv = Object.fromEntries(BUILD_ENV_KEYS.map((k) => [k, process.env[k]]));
	process.env.BUILD_DEFAULT_RELAYS = JSON.stringify([`ws://127.0.0.1:${logicalPort}`]);
	process.env.BUILD_BOOTSTRAP_RELAYS = process.env.BUILD_DEFAULT_RELAYS;
	process.env.BUILD_DEFAULT_BLOSSOM_SERVERS = "[]";
	if (options.configKeys) process.env.BUILD_CONFIG_KEYS = JSON.stringify(options.configKeys);
	else delete process.env.BUILD_CONFIG_KEYS;
	if (options.configMirrors) process.env.BUILD_CONFIG_MIRRORS = options.configMirrors.join(",");
	else delete process.env.BUILD_CONFIG_MIRRORS;
	if (options.configMode) process.env.CONFIG_SIGNED_MODE = options.configMode;
	else delete process.env.CONFIG_SIGNED_MODE;
	try {
		await build({ root: ROOT, logLevel: "warn", build: { outDir, emptyOutDir: true } });
	} finally {
		for (const k of BUILD_ENV_KEYS) {
			if (savedEnv[k] === undefined) delete process.env[k];
			else process.env[k] = savedEnv[k];
		}
	}

	let bridge;
	const relay = createFakeRelay({ onDeliver: (connId, msg) => bridge.deliver(connId, msg) });
	bridge = createWsBridge(relay, { port: bridgePorts[0] });
	await bridge.start();
	const extraBridges = [];
	for (const port of bridgePorts.slice(1)) {
		const extra = createWsBridge(relay, { port });
		await extra.start();
		extraBridges.push(extra);
	}
	// holdAcks: сокет остаётся открытым, OK не уходит (зомби из NAY-92). Остальное — как раньше.
	let holdAcks = false;
	const pump = setInterval(() => {
		if (!holdAcks) {
			relay.flushAll();
			return;
		}
		while (relay.pending().some((p) => p.msg[0] !== "OK")) {
			relay.reorder((a, b) => Number(a.msg[0] === "OK") - Number(b.msg[0] === "OK"));
			relay.flushNext();
		}
	}, 5);

	// «Чёрная дыра»: принимает TCP и молчит — WebSocket не получает ни отказа, ни ответа.
	let blackHole = null;
	const holeSockets = new Set();
	if (options.blackHolePort) {
		blackHole = net.createServer((sock) => {
			holeSockets.add(sock);
			sock.on("close", () => holeSockets.delete(sock));
			sock.on("error", () => {});
		});
		await new Promise((r) => blackHole.listen(options.blackHolePort, "127.0.0.1", r));
	}

	const server = await preview({ root: ROOT, logLevel: "warn", build: { outDir }, preview: { host: "127.0.0.1", port: 0 } });
	const address = server.httpServer.address();
	const baseUrl = `http://127.0.0.1:${address.port}/`;

	const browser = await chromium.launch({ executablePath: chromePath(), headless: process.env.E2E_HEADED !== "1" });
	const pageErrors = [];

	// Каждый человек — свой контекст браузера: своя IndexedDB, как отдельное устройство.
	// initScript — код, выполняемый до скриптов страницы (например, сломать WebCrypto Ed25519).
	async function newDevice(label, { initScript } = {}) {
		const ctx = await browser.newContext({ locale: "en-US", timezoneId: "Europe/Moscow", reducedMotion: "reduce" });
		if (initScript) await ctx.addInitScript(initScript);
		const page = await ctx.newPage();
		page.on("pageerror", (e) => pageErrors.push(`${label}: ${e.message}`));
		await page.goto(baseUrl);
		await settleServiceWorker(page);
		return page;
	}

	function writeOutFile(name, text) {
		writeFileSync(path.join(outDir, name), text);
	}

	// Зеркало config.signed.json на другом «хосте» (порт): CORS открыт, содержимое меняется на лету.
	// body: строка (200), null (404), либо { hang: true } — принимает запрос и не отвечает.
	const mirrors = [];
	async function startMirror(initial, port = 0) {
		const state = { body: initial, hits: 0 };
		const srv = http.createServer((req, res) => {
			state.hits++;
			res.setHeader("access-control-allow-origin", "*");
			if (state.body && state.body.hang) return;
			if (state.body == null) {
				res.statusCode = 404;
				return res.end("nope");
			}
			res.setHeader("content-type", "application/json");
			res.end(state.body);
		});
		await new Promise((r) => srv.listen(port, "127.0.0.1", r));
		mirrors.push(srv);
		return { url: `http://127.0.0.1:${srv.address().port}/config.signed.json`, state, close: () => srv.closeAllConnections?.() };
	}

	async function stop() {
		await browser.close().catch(() => {});
		for (const m of mirrors) { m.closeAllConnections?.(); m.close(); }
		for (const sock of holeSockets) sock.destroy();
		if (blackHole) await new Promise((r) => blackHole.close(() => r()));
		for (const b of extraBridges) await b.stop();
		await new Promise((r) => server.httpServer.close(() => r()));
		clearInterval(pump);
		await bridge.stop();
		rmSync(outDir, { recursive: true, force: true });
	}

	return {
		baseUrl,
		relay,
		browser,
		newDevice,
		pageErrors,
		stop,
		outDir,
		writeOutFile,
		startMirror,
		setHoldAcks(on) {
			holdAcks = Boolean(on);
		},
		freezeRelay() {
			bridge.freeze();
		},
		thawRelay() {
			bridge.thaw();
		},
		dropRelaySockets() {
			bridge.dropClients();
		},
	};
}

// Первый заход в чистый профиль: Service Worker берёт управление, и main.jsx один раз
// перезагружает страницу (controllerchange). Если это случится посреди сценария — «Execution
// context was destroyed» (так падал тест «выход…», 2026-10-22). Дожидаемся контроллера и сами
// перезагружаем страницу: с контроллером с самого начала приложение больше не перезагружается.
export async function settleServiceWorker(page) {
	const controlled = await page
		.waitForFunction(() => !("serviceWorker" in navigator) || Boolean(navigator.serviceWorker.controller), null, { timeout: 15_000 })
		.then(() => true)
		.catch(() => false);
	if (!controlled) return;
	await page.reload({ waitUntil: "load" });
}

export const PASSWORD = "correct horse battery 42";

// Регистрация «Я здесь впервые»: имя и пароль → 12 слов → проверка трёх слов → сразу в приложение.
// Возвращает npub нового аккаунта (считаем из фразы: экрана «Готово» с ключом больше нет).
export async function register(page, name) {
	await page.getByText("I'm new here", { exact: true }).click();
	await page.getByLabel("Sign-in name").fill(name);
	await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await page.getByLabel("Repeat password").fill(PASSWORD);
	await page.getByRole("button", { name: "Continue" }).click();
	const saved = page.getByRole("button", { name: "I've saved the words" });
	await saved.waitFor();
	const words = await page.locator("ol.mnemonic-display__list li").allInnerTexts();
	if (words.length !== 12) throw new Error(`ожидалось 12 слов, а не ${words.length}`);
	await saved.click();
	const labels = await page.locator("label", { hasText: /^Word #\d+$/ }).allInnerTexts();
	if (labels.length !== 3) throw new Error(`ожидалось 3 слова для проверки, а не ${labels.length}`);
	for (const label of labels) {
		const n = Number(label.match(/\d+/)[0]);
		await page.getByLabel(label, { exact: true }).fill(words[n - 1].replace(/^\s*\d+\.?\s*/, "").trim());
	}
	await page.getByRole("button", { name: "Done, sign me in" }).click();
	await page.getByRole("button", { name: "Contacts" }).first().waitFor();
	const clean = words.map((w) => w.replace(/^\s*\d+\.?\s*/, "").trim());
	page.lastWords = clean;
	const key = await mnemonicToPrivateKey(clean.join(" "));
	return npubEncode(bytesToHex(getPublicKey(key)));
}

// «Диагностика» из меню карточки аккаунта (после register).
export async function openDiagnostics(page) {
	await page.locator("summary.drawer-more").first().click();
	await page.locator(".menu-pop").getByRole("button", { name: "Diagnostics" }).first().click();
	await page.getByRole("heading", { level: 1, name: "Diagnostics" }).first().waitFor();
}
