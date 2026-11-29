// NAY-88. Один проход Chrome: форма поста, срок, экран «Сегодня».
// Реле здесь — тестовый из e2e (лимит не режет). Это не проверка пагинации
// и не второй телефон. Запуск вручную: node --test tests/e2e/nay88-today.manual.mjs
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

test("форма поста публикует черновик, срок опубликованного поста виден на экране Сегодня", async () => {
	const page = await stack.newDevice("owner");
	await page.setViewportSize({ width: 1280, height: 900 });
	await register(page, "Probe");

	try {
		await scenario(page);
	} catch (err) {
		const buttons = await page.getByRole("button").allInnerTexts().catch(() => []);
		const summaries = await page.locator("summary").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label"))).catch(() => []);
		const headings = await page.locator("h1,h2").allInnerTexts().catch(() => []);
		console.log("HEADINGS", headings);
		console.log("BUTTONS", buttons);
		console.log("SUMMARIES", summaries);
		throw err;
	}
});

async function scenario(page) {
	await page.getByRole("button", { name: "Channels" }).first().click();
	await page.getByRole("button", { name: "Create channel" }).first().click();
	await page.locator(".channel-form input[id$=-name]").first().fill("Due probe");
	for (let i = 0; i < 10; i += 1) {
		await page.locator(".channel-form button[type=submit]").first().click();
		const gone = await page.locator(".channel-form").first().waitFor({ state: "detached", timeout: 3000 }).then(() => true, () => false);
		if (gone) break;
	}
	await page.getByText("Due probe", { exact: true }).first().click();
	await page.getByRole("button", { name: "Write a post" }).first().click();
	await page.locator("#new-post-title").fill("Черновик с формы");
	await expect.poll(() => stack.relay.stored().filter((event) => event.kind === 30081).length, { timeout: 8000 }).toBeGreaterThan(0);

	await page.locator(".composer-card .ProseMirror, .composer-card textarea").first().click();
	await page.keyboard.type("Срок для экрана Сегодня");
	await page.locator(".composer-card button[type=submit]").first().click();
	await page.locator(".feed-item", { hasText: "Срок для экрана Сегодня" }).first().click();

	await page.locator('summary[aria-label^="Actions for post"]').click();
	page.once("dialog", (dialog) => dialog.accept("2026-12-01"));
	await page.getByRole("button", { name: "Set due date" }).click();
	await expect.poll(() => stack.relay.stored().filter((event) => event.kind === 30061).length, { timeout: 8000 }).toBeGreaterThan(0);

	await page.getByRole("button", { name: "Journal" }).first().click();
	await page.getByRole("button", { name: "Today" }).click();
	await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
	await expect(page.locator(".today-record", { hasText: "Срок для экрана Сегодня" })).toBeVisible();
	await expect(page.getByRole("heading", { name: "Later" })).toBeVisible();
	assert.deepEqual(stack.pageErrors, []);
}
