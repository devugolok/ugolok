// Комментарии под записью канала, вариант «Нить»: шапка (аватар, имя, «автор», время), текст без пузыря,
// подвал «Ответить» · ♡ · смайлик-пикер · чипы; ответы — вложенная ветка. Сердечко — моя реакция ❤️:
// контур → заливка → контур. Анти-спам (rate-limiter.js): до 3 комментариев и до 3 реакций за 5 с —
// три комментария подряд проходят без пауз (жалоба владельца 2026-10-29: «коммент не отправился»),
// четвёртая реакция в окне — ошибка прямо под комментарием.
//
// E2E_SHOTS_DIR=… — дополнительно снимки ветки на 390/820/1280 px в светлой и тёмной теме.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect } from "playwright/test";
import { startStack, register, PASSWORD } from "./stack.mjs";

const LIMIT_MS = 5200;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

let stack;
before(async () => {
	stack = await startStack();
});
after(async () => {
	await stack?.stop();
});

async function comment(page, scope, text) {
	const form = page.locator(scope).first();
	const input = form.locator(".composer__input").first();
	await input.click();
	await input.fill(text);
	await form.locator(".composer__send").first().click();
	await expect(page.locator(".cmt__body", { hasText: text.replace(/\*/g, "") })).toBeVisible();
}

test("комментарии «Нить»: вёрстка ветки и сердечко контур ↔ заливка", async () => {
	const page = await stack.newDevice("owner");
	await page.setViewportSize({ width: 1280, height: 900 });
	await register(page, "Andrey");
	try {
		await scenario(page);
	} catch (e) {
		if (process.env.E2E_FAIL_SHOT) await page.screenshot({ path: process.env.E2E_FAIL_SHOT, fullPage: true });
		throw e;
	}
	assert.deepEqual(stack.pageErrors, []);
});

// Всплывашка меню «паркуется» вне <details> (use-details-menu.js) — ищем открытую на всей странице.
async function pickEmoji(page, label) {
	await page.locator(`.reaction-picker-pop button[aria-label="${label}"]`).locator("visible=true").click();
}

async function openPost(page) {
	await page.getByRole("button", { name: "Channels" }).first().click();
	await page.getByText("Garden club", { exact: true }).first().click();
	await page.locator(".feed-item", { hasText: "Weekend plan" }).first().click();
	await page.locator(".cmt").first().waitFor();
}

async function scenario(page) {
	await page.getByRole("button", { name: "Channels" }).first().click();
	await page.getByRole("button", { name: "Create channel" }).first().click();
	await page.locator(".channel-form input[id$=-name]").first().fill("Garden club");
	// Сразу после входа соединение с relay может ещё подниматься («нет активного соединения») — повторяем отправку.
	for (let i = 0; i < 10; i++) {
		await page.locator(".channel-form button[type=submit]").first().click();
		const gone = await page.locator(".channel-form").first().waitFor({ state: "detached", timeout: 3000 }).then(() => true, () => false);
		if (gone) break;
	}
	await page.getByText("Garden club", { exact: true }).first().click();

	await page.getByRole("button", { name: "Write a post" }).first().click();
	await page.locator(".composer-card .ProseMirror, .composer-card textarea").first().click();
	await page.keyboard.type("Weekend plan: weeding, watering, tying up the cucumbers. Who is in?");
	await page.locator(".composer-card button[type=submit]").first().click();
	await page.locator(".feed-item", { hasText: "Weekend plan" }).first().click();
	await page.locator('form[aria-label="New comment"]').first().waitFor();

	await comment(page, 'form[aria-label="New comment"]', "I will come at ten and bring the pruner and gloves.");
	await page.locator(".cmt__reply").first().click();
	await comment(page, ".cmt-reply-form", "Great! The cucumbers really need tying up before they overgrow.");
	await comment(page, 'form[aria-label="New comment"]', "Is anyone bringing seedlings? I have spare **tomatoes** and basil.");

	// Вёрстка: без пузыря; шапка — аватар xs, имя, «автор», время; подвал; ответ — во вложенном списке.
	await expect(page.locator(".cmt")).toHaveCount(3);
	assert.equal(await page.locator(".cmt .message-bubble").count(), 0);
	const first = page.locator(".cmt-list > .cmt").first();
	const head = first.locator(":scope > .cmt__box > .cmt__head");
	await expect(head.locator(".avatar--xs")).toBeVisible();
	await expect(head.locator(".cmt__name")).toHaveText("Andrey");
	await expect(head.locator(".cmt__op")).toBeVisible();
	await expect(head.locator("time.cmt__time")).toBeVisible();
	await expect(first.locator(":scope > .cmt__box > .cmt__foot .cmt__reply")).toBeVisible();
	await expect(first.locator(":scope > .cmt-list--replies > .cmt .cmt__body")).toHaveText(/cucumbers/);
	// Текст на всю ширину колонки: тело комментария не уже шапки (нет пузыря с отступом под аватар).
	const bodyBox = await first.locator(":scope > .cmt__box > .cmt__body").boundingBox();
	const headBox = await head.boundingBox();
	assert.ok(Math.abs(bodyBox.x - headBox.x) < 1, "текст начинается от края шапки, а не после аватара");
	// Нить ответов: тонкая линия слева.
	const border = await first.locator(":scope > .cmt-list--replies").evaluate((el) => getComputedStyle(el).borderInlineStartWidth);
	assert.equal(border, "2px");

	// Сердечко: контур → нажатие → залито, 1 → (окно лимитера) → снова контур, без счётчика.
	const like = first.locator(":scope > .cmt__box .cmt__like");
	await expect(like).toHaveAttribute("aria-pressed", "false");
	await expect(like.locator(".cmt__count")).toHaveCount(0);
	await like.click();
	await expect(like).toHaveAttribute("aria-pressed", "true");
	await expect(like).toHaveClass(/is-liked/);
	await expect(like.locator(".cmt__count")).toHaveText("1");
	const accent = await page.evaluate(() => {
		const probe = document.createElement("span");
		probe.style.color = "var(--accent)";
		document.body.append(probe);
		const c = getComputedStyle(probe).color;
		probe.remove();
		return c;
	});
	// Цвет кнопки плавно переходит (transition) — ждём конечное значение.
	await expect.poll(() => like.evaluate((el) => getComputedStyle(el).color), { message: "моё сердечко — цветом акцента" }).toBe(accent);
	// Переживает перечитывание из базы (не только оптимистичное состояние).
	// Публикация реакции (подпись → relay → база) идёт после оптимистичной заливки — даём ей завершиться
	// (заодно истекает окно лимитера) и проверяем, что лайк переживает перезагрузку.
	await pause(LIMIT_MS);
	await page.reload();
	await page.getByLabel("Password for this space").fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in to Ugolok" }).click();
	await openPost(page);
	const likeAgain = page.locator(".cmt-list > .cmt").first().locator(":scope > .cmt__box .cmt__like");
	await expect(likeAgain).toHaveAttribute("aria-pressed", "true");
	await expect(likeAgain.locator(".cmt__count")).toHaveText("1");
	await likeAgain.click();
	await expect(likeAgain).toHaveAttribute("aria-pressed", "false");
	await expect(likeAgain).not.toHaveClass(/is-liked/);
	await expect(likeAgain.locator(".cmt__count")).toHaveCount(0);

	// Смайлик-пикер на ответе (второй .cmt в ветке): 👍 → чип; ❤️ заменяет 👍 (одна реакция на человека);
	// это 2-я и 3-я реакция в окне — четвёртая отклоняется лимитером, ошибка под этим комментарием.
	const second = page.locator(".cmt-list > .cmt").nth(1);
	const foot = second.locator(":scope > .cmt__box > .cmt__foot");
	await foot.locator("summary.cmt__react").click();
	await pickEmoji(page, "thumbs up");
	await expect(foot.locator(".cmt__chip")).toHaveCount(1);
	await expect(foot.locator(".cmt__chip")).toHaveAttribute("aria-pressed", "true");
	const like2 = foot.locator(".cmt__like");
	await like2.click();
	await expect(like2).toHaveAttribute("aria-pressed", "true");
	await expect(foot.locator(".cmt__chip")).toHaveCount(0);
	await like2.click();
	await expect(second.locator(":scope > .cmt__box > .cmt__error")).toHaveText("Too fast — please wait a moment");
	await expect(like2).toHaveAttribute("aria-pressed", "true");
	await expect(page.locator(".cmt__error")).toHaveCount(1);
	// Порядок подвала: «Ответить» · ♡ · смайлик — в одну строку.
	const ys = await Promise.all([".cmt__reply", ".cmt__like", "summary.cmt__react"].map((sel) => foot.locator(sel).boundingBox()));
	assert.ok(ys[0].x < ys[1].x && ys[1].x < ys[2].x && Math.abs(ys[0].y + ys[0].height / 2 - (ys[2].y + ys[2].height / 2)) < 2, "Ответить · ♡ · смайлик в одной строке");

	if (process.env.E2E_SHOTS_DIR) {
		const dir = process.env.E2E_SHOTS_DIR;
		mkdirSync(dir, { recursive: true });
		// Для снимков: лайк на первом комментарии, 👍 вместо ❤️ на втором — видно залитое и контурное
		// сердечко, смайлик и чип реакции.
		await pause(LIMIT_MS);
		const l = page.locator(".cmt-list > .cmt").first().locator(":scope > .cmt__box .cmt__like");
		await l.click();
		await expect(l).toHaveAttribute("aria-pressed", "true");
		await foot.locator("summary.cmt__react").click();
		await pickEmoji(page, "thumbs up");
		await expect(foot.locator(".cmt__chip")).toHaveCount(1);
		await page.mouse.move(1, 1); // убрать hover с кнопки
		for (const theme of ["light", "dark"]) {
			await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
			for (const width of [390, 820, 1280]) {
				await page.setViewportSize({ width, height: width < 600 ? 844 : 1000 });
				await pause(300);
				await page.locator(".cmt-section").first().scrollIntoViewIfNeeded();
				await page.screenshot({ path: path.join(dir, `comments-${width}-${theme}.png`) });
			}
		}
	}
}
