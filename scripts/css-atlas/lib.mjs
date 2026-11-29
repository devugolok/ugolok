// Атлас скриншотов (рефакторинг CSS, PROCESS-DOCS/CSS-AUDIT): общие части
// для seed.mjs (наполнение двух тестовых аккаунтов) и shoot.mjs (съёмка).
//
// Работает против локального dev-сервера (vite на ATLAS_URL, по умолчанию
// :5199) с локальными relay и Blossom. Профили Chrome — постоянные
// (launchPersistentContext): IndexedDB с ключами и перепиской живёт в
// профиле, поэтому наполнение делается один раз, а съёмка «до» и «после»
// идёт с одного и того же состояния. Учётные данные генерируются и лежат в
// профиле (creds.json) — в git и в вывод не попадают.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { chromium } from "playwright";

export const BASE = process.env.ATLAS_URL || "http://localhost:5199/";
export const ROOT = path.resolve(process.env.ATLAS_DIR || "PROCESS-DOCS/CSS-AUDIT/atlas");
export const CHROME = process.env.ATLAS_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function profileDir(name) {
	return path.join(ROOT, "profiles", name);
}

export function creds(name) {
	const dir = profileDir(name);
	const file = path.join(dir, "creds.json");
	fs.mkdirSync(dir, { recursive: true });
	if (!fs.existsSync(file)) {
		const c = { login: "atlas" + name.toLowerCase() + crypto.randomBytes(2).toString("hex"), password: crypto.randomBytes(12).toString("base64url") };
		fs.writeFileSync(file, JSON.stringify(c));
	}
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

// userDataDir — каталог профиля Chrome (для съёмки — копия, см. shoot.mjs).
export async function launch(userDataDir, { width = 1280, height = 860 } = {}) {
	const ctx = await chromium.launchPersistentContext(userDataDir, {
		executablePath: CHROME,
		headless: true,
		viewport: { width, height },
		reducedMotion: "reduce",
		locale: "ru-RU",
		timezoneId: "Europe/Moscow",
		permissions: ["clipboard-read", "clipboard-write"],
	});
	const page = ctx.pages()[0] || (await ctx.newPage());
	page.on("pageerror", (e) => console.error("  pageerror:", e.message));
	return { ctx, page };
}

// Вызов функции модуля приложения прямо в странице: в dev-режиме Vite отдаёт
// модули по пути из src, и импорт возвращает тот же экземпляр, что у приложения.
export function call(page, modulePath, fnName, ...args) {
	return page.evaluate(
		async ([m, f, a]) => {
			const mod = await import(m);
			const r = await mod[f](...a);
			return r === undefined ? null : JSON.parse(JSON.stringify(r));
		},
		[modulePath, fnName, args],
	);
}

export function signal(page, modulePath, name) {
	return page.evaluate(
		async ([m, n]) => {
			const v = (await import(m))[n].value;
			return v === undefined ? null : JSON.parse(JSON.stringify(v));
		},
		[modulePath, name],
	);
}

export function goTo(page, placeObj) {
	return call(page, "/src/ui/signals/place.js", "goTo", placeObj);
}

// Вход: регистрация нового аккаунта (с подтверждением фразы) либо вход
// паролем в уже созданный. Возвращает pubkey владельца.
export async function enter(page, c) {
	await page.goto(BASE);
	await page.waitForSelector(".unlock-home, .unlock-card, .app-layout", { timeout: 30000 });
	await wait(800);
	if (await page.$(".app-layout")) return ownPubkey(page);
	const pw = await page.$("#login-password");
	if (pw && !(await page.$("#reg-login"))) {
		await pw.fill(c.password);
		await page.click(".auth-layout form button[type=submit]");
	} else {
		await page.getByText("Я здесь впервые", { exact: true }).click();
		await page.waitForSelector("#reg-login");
		await page.fill("#reg-login", c.login);
		await page.fill("#reg-password", c.password);
		await page.fill("#reg-password-confirm", c.password);
		await page.click(".auth-layout form button[type=submit]");
		await page.waitForSelector(".mnemonic-display li", { timeout: 60000 });
		const words = await page.$$eval(".mnemonic-display li", (els) => els.map((e) => e.textContent.replace(/^\s*\d+\.\s*/, "").trim()).filter(Boolean));
		await page.click("text=Я сохранил слова");
		for (const label of await page.$$eval("label[for^=check-word-]", (ls) => ls.map((l) => [l.getAttribute("for"), l.textContent]))) {
			await page.fill(`#${label[0]}`, words[Number(label[1].match(/\d+/)[0]) - 1]);
		}
		await page.click(".auth-layout form button[type=submit]");
	}
	await page.waitForSelector(".app-layout", { timeout: 60000 });
	await wait(1500);
	return ownPubkey(page);
}

export async function ownPubkey(page) {
	const u = await signal(page, "/src/ui/signals/auth.js", "currentUser");
	return u?.id ?? null;
}
