// NAY-93 этап 1. Два профиля, изолированная сборка этой ветки.
// 1) Сокет к локальному реле жив, сервер не читает кадры — таймаут OK, не «Nothing was sent».
// 2) TCP оборван и сеть контекста offline — другая фраза, сырого русского publisher нет.
// Оба раза комментарий не появляется в треде и не считается отправленным.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect } from "playwright/test";
import { startStack, register } from "./stack.mjs";

const SHOTS = process.env.NAY93_SHOTS || path.join("/tmp", "nay93-shots");
const TIMEOUT_COPY = "The server did not confirm delivery in time. It was not saved as sent.";
const DROP_COPY = "The connection dropped. The server did not confirm delivery.";

let stack;
before(async () => {
	mkdirSync(SHOTS, { recursive: true });
	stack = await startStack();
});
after(async () => {
	await stack?.stop();
});

function storedComments() {
	return stack.relay.stored().filter((event) => event.kind === 30062).length;
}

async function openComposer(page) {
	await page.getByRole("button", { name: "Channels" }).first().click();
	await page.getByRole("button", { name: "Create channel" }).first().click();
	await page.locator(".channel-form input[id$=-name]").first().fill("Garden notes");
	for (let i = 0; i < 10; i++) {
		await page.locator(".channel-form button[type=submit]").first().click();
		const gone = await page
			.locator(".channel-form")
			.first()
			.waitFor({ state: "detached", timeout: 3000 })
			.then(() => true, () => false);
		if (gone) break;
	}
	await page.getByText("Garden notes", { exact: true }).first().click();
	await page.getByRole("button", { name: "Write a post" }).first().click();
	await page.locator(".composer-card .ProseMirror, .composer-card textarea").first().click();
	await page.keyboard.type("Late post for the offline check.");
	await page.locator(".composer-card button[type=submit]").first().click();
	await page.locator(".feed-item", { hasText: "Late post" }).first().click();
	await page.locator('form[aria-label="New comment"]').first().waitFor();
}

async function sendComment(page, text) {
	const form = page.locator('form[aria-label="New comment"]').first();
	const input = form.locator(".composer__input").first();
	await input.click();
	await input.fill(text);
	await form.locator(".composer__send").first().click();
	return input;
}

test("два профиля: таймаут живого сокета и настоящий обрыв показывают разные английские фразы", async () => {
	const alice = await stack.newDevice("alice");
	const bob = await stack.newDevice("bob");
	await alice.setViewportSize({ width: 1280, height: 900 });
	await bob.setViewportSize({ width: 1280, height: 900 });
	await register(alice, "Alice Nay93");
	await register(bob, "Bob Nay93");
	await expect(bob.getByRole("button", { name: "Contacts" }).first()).toBeVisible();

	await openComposer(alice);
	const before = storedComments();

	stack.freezeRelay();
	const timeoutInput = await sendComment(alice, "ack-timeout-try");
	const timeoutAlert = alice.getByRole("alert").filter({ hasText: TIMEOUT_COPY });
	await expect(timeoutAlert).toBeVisible({ timeout: 15000 });
	await expect(alice.getByRole("alert").filter({ hasText: "Nothing was sent" })).toHaveCount(0);
	await expect(alice.getByText(/publisher:|таймаут|ensureConnected/)).toHaveCount(0);
	await expect(timeoutInput).toHaveValue("ack-timeout-try");
	await expect(alice.locator(".cmt__body", { hasText: "ack-timeout-try" })).toHaveCount(0);
	assert.equal(storedComments(), before, "пока сервер не читает сокет, комментарий в реле не попадает");
	await alice.screenshot({ path: path.join(SHOTS, "timeout.png") });

	// Кадр уже лежал в буфере сокета. После thaw реле может его принять — это не новая отправка.
	stack.thawRelay();
	await alice.waitForTimeout(800);
	const afterThaw = storedComments();
	assert.ok(afterThaw === before || afterThaw === before + 1, `после thaw событий ${afterThaw}, было ${before}`);

	await alice.context().setOffline(true);
	stack.dropRelaySockets();
	const dropInput = await sendComment(alice, "real-drop-try");
	const dropAlert = alice.getByRole("alert").filter({ hasText: DROP_COPY });
	await expect(dropAlert).toBeVisible({ timeout: 15000 });
	await expect(alice.getByRole("alert").filter({ hasText: TIMEOUT_COPY })).toHaveCount(0);
	await expect(alice.getByText(/publisher:|таймаут|реле:/)).toHaveCount(0);
	await expect(dropInput).toHaveValue("real-drop-try");
	await expect(alice.locator(".cmt__body", { hasText: "real-drop-try" })).toHaveCount(0);
	assert.equal(storedComments(), afterThaw, "оборванный сокет не доставляет новый комментарий");
	await alice.screenshot({ path: path.join(SHOTS, "disconnect.png") });

	await bob.getByRole("button", { name: "Channels" }).first().click();
	await expect(bob.getByText("ack-timeout-try")).toHaveCount(0);
	await expect(bob.getByText("real-drop-try")).toHaveCount(0);
	await bob.screenshot({ path: path.join(SHOTS, "bob.png") });
	assert.deepEqual(stack.pageErrors, []);
});
