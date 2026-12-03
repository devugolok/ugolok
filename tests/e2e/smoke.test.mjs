// Дымовой проход перед разбиением больших экранов (Preact-план, 2026-10-22): каждый раздел из
// навигации открывается в настоящей сборке без ошибок на странице. Запуск: npm run test:e2e
// (локально, Chrome; в CI не входит — см. stack.mjs).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { expect } from "playwright/test";
import { startStack, register } from "./stack.mjs";

let stack;
before(async () => {
	stack = await startStack();
});
after(async () => {
	await stack?.stop();
});

// Пункты бокового меню (nav-groups.jsx); у каждого экрана — заголовок h1 (screen.jsx).
const SECTIONS = ["Journal", "Contacts", "Chats", "Channels", "Files"];

test("дым: каждый раздел навигации открывается, на странице нет ошибок", async () => {
	const page = await stack.newDevice("smoke");
	await register(page, "smoke");
	for (const name of SECTIONS) {
		const nav = page.getByRole("button", { name, exact: true }).first();
		await nav.click();
		await expect(page.locator("h1.screen-head__title").first()).toBeVisible();
		await expect(page.locator("h1.screen-head__title").first()).not.toBeEmpty();
	}
	// «Файлы»: поле выбора файлов для загрузки на месте
	await page.getByRole("button", { name: "Files", exact: true }).first().click();
	await expect(page.locator("input[type=file]").first()).toBeAttached();
	assert.deepEqual(stack.pageErrors, []);
});

test("дым: стартовый экран без аккаунта — две плитки, «Быстрая связь», строка состояния и лист", async () => {
	const page = await stack.newDevice("visitor");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("Write and call without limits");
	await expect(page.getByText("I'm new here", { exact: true })).toBeVisible();
	await expect(page.getByText("I already have an account", { exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: /Quick chat without an account/ })).toBeVisible();
	await expect(page.locator("details")).toHaveCount(0);

	// Стили плиток не должны сталкиваться с чужими (был общий класс .tile в чате: плитки вырастали до 360 px).
	const tileBox = await page.locator(".start-tile--main").boundingBox();
	assert.ok(tileBox.height >= 80 && tileBox.height <= 180, `высота плитки ${tileBox.height}`);

	// Строка состояния: слова, а не только цвет; по нажатию — лист с тремя службами.
	const status = page.locator("button.status");
	await expect(status).toBeVisible();
	await expect(status).not.toHaveText("");
	await status.click();
	const sheet = page.getByRole("dialog", { name: "Ugolok status" });
	await expect(sheet.getByRole("listitem")).toHaveCount(3);
	await expect(sheet.getByRole("button", { name: "Measure again" })).toBeVisible();
	await expect(sheet.getByRole("button", { name: /Another server/ })).toBeVisible();
	await expect(sheet.getByRole("button", { name: "Close" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(sheet).toBeHidden();
	await expect(status).toBeFocused();
	assert.deepEqual(stack.pageErrors, []);
});
