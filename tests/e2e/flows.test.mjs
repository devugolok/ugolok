// Сквозные сценарии глазами человека (см. stack.mjs: как и где это запускается).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { expect } from "playwright/test";
import { startStack, register, PASSWORD } from "./stack.mjs";
import { buildInviteUrl } from "../../src/domain/rooms/room-invite.js";

let stack;
before(async () => {
	stack = await startStack();
});
after(async () => {
	await stack?.stop();
});

test("регистрация → приложение; перезагрузка → «С возвращением»: неверный пароль не пускает, верный — пускает", async () => {
	const page = await stack.newDevice("solo");
	await register(page, "solo");
	await expect(page.getByText("solo", { exact: true }).first()).toBeVisible();

	await page.reload();
	await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
	await page.getByLabel("Password for this space").fill("not the password");
	await page.getByRole("button", { name: "Sign in to Ugolok" }).click();
	await expect(page.getByText("Wrong password.")).toBeVisible();

	await page.getByLabel("Password for this space").fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in to Ugolok" }).click();
	await expect(page.getByRole("button", { name: "Contacts" }).first()).toBeVisible();
	assert.deepEqual(stack.pageErrors, []);
});

test("двое: запрос в контакты → принят → сообщение дошло, у получателя счётчик непрочитанного", async () => {
	const alice = await stack.newDevice("alice");
	const bob = await stack.newDevice("bob");
	await register(alice, "alice");
	const bobNpub = await register(bob, "bob");

	await alice.getByRole("button", { name: "Contacts" }).first().click();
	await alice.getByRole("button", { name: "Add", exact: true }).click();
	await alice.getByPlaceholder("npub or hex key").fill(bobNpub);
	await alice.getByRole("button", { name: "Send request" }).click();

	await bob.getByRole("button", { name: "Requests" }).first().click();
	await expect(bob.getByText("alice", { exact: true }).first()).toBeVisible({ timeout: 15000 });
	await bob.getByRole("button", { name: "Accept" }).click();

	await expect(alice.getByRole("button", { name: "Open chat with bob" })).toBeVisible({ timeout: 15000 });
	await alice.getByRole("button", { name: "Open chat with bob" }).click();
	// Сразу после открытия чата окно ещё доустраивается (~100 мс) и может стереть только что введённый
	// текст — человек так быстро не печатает; тест вводит повторно, пока текст не «встал».
	const composer = alice.getByRole("textbox", { name: "Message" });
	await expect(async () => {
		await composer.fill("Hello from Alice e2e");
		await alice.waitForTimeout(300);
		await expect(composer).toHaveValue("Hello from Alice e2e", { timeout: 500 });
	}).toPass({ timeout: 15000 });
	await alice.getByRole("button", { name: "Send" }).click();
	await expect(alice.getByLabel("bob", { exact: true }).getByText("Hello from Alice e2e")).toBeVisible();

	await bob.getByRole("button", { name: "Chats" }).first().click();
	const row = bob.getByRole("button", { name: "Open chat with alice" });
	await expect(row).toBeVisible({ timeout: 15000 });
	await expect(bob.locator("li", { has: row }).getByText("1", { exact: true })).toBeVisible();
	await row.click();
	// Лента переписки подписана именем собеседника; всплывающее уведомление с тем же текстом — не она.
	await expect(bob.getByLabel("alice", { exact: true }).getByText("Hello from Alice e2e")).toBeVisible();
	assert.deepEqual(stack.pageErrors, []);
});

test("ссылка-приглашение: «Вас позвали», пароль комнаты убран из адресной строки, «Не сейчас» — главная", async () => {
	const page = await stack.newDevice("guest");
	const url = buildInviteUrl(stack.baseUrl, { name: "Room of mom", password: "s3cret", suffix: "a1b2c3" });
	await page.goto(url);
	await expect(page.getByText("You've been invited to talk")).toBeVisible();
	await expect(page.getByText(/Room of mom/)).toBeVisible();
	assert.equal(new URL(page.url()).hash, "");
	assert.ok(!page.url().includes("/r"), page.url());

	await page.getByRole("button", { name: "Not now" }).click();
	await expect(page.getByText("I'm new here", { exact: true })).toBeVisible();
	assert.deepEqual(stack.pageErrors, []);
});

test("выход: снова экран входа, аккаунт в списке, вход паролем возвращает в приложение", async () => {
	const page = await stack.newDevice("leaver");
	await register(page, "leaver");
	await page.getByRole("button", { name: "Log out" }).click();
	await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
	await expect(page.getByText("leaver", { exact: true })).toBeVisible();
	await page.getByLabel("Password for this space").fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in to Ugolok" }).click();
	await expect(page.getByRole("button", { name: "Contacts" }).first()).toBeVisible();
	assert.deepEqual(stack.pageErrors, []);
});

test("вход по 12 словам на другом устройстве: слова → логин и пароль → то же приложение", async () => {
	const first = await stack.newDevice("owner-a");
	await register(first, "owner-a");
	const words = first.lastWords;
	assert.equal(words.length, 12);

	const second = await stack.newDevice("owner-b");
	await second.getByText("I already have an account", { exact: true }).click();
	await second.getByLabel("12 words", { exact: true }).fill(words.join(" "));
	await second.getByRole("button", { name: "Continue" }).click();
	await second.getByLabel("Login", { exact: true }).fill("owner-b");
	await second.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await second.getByLabel("Repeat password").fill(PASSWORD);
	await second.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(second.getByRole("button", { name: "Contacts" }).first()).toBeVisible({ timeout: 15000 });
	assert.deepEqual(stack.pageErrors, []);
});
