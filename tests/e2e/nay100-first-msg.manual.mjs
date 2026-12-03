// NAY-100. Живой прогон на изолированной сборке этой ветки.
// Два контекста Chrome, раздельные хранилища, локальный relay. В npm test не входит.
//
// После удаления чата и повторной публикации пакета ключей старый чат не возвращается,
// а первое и следующие сообщения нового разговора доходят в обе стороны.
// Затем перезапуск вкладок и обрыв сокета (офлайн → онлайн).
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect } from "playwright/test";
import { decode } from "nostr-tools/nip19";
import { startStack, register, PASSWORD } from "./stack.mjs";
import { isCommitter } from "../../src/domain/messaging/chat.js";

const SHOTS = process.env.NAY100_SHOTS || path.join("/tmp", "nay100-shots");
const RESULT = process.env.NAY100_RESULT || path.join("/tmp", "nay100-result.json");
const HELLO = "nay100-hello";
const OLD = "nay100-old";
const FRESH = "nay100-new";
const REPLY = "nay100-reply";
const LATER = "nay100-later";
const BACK = "nay100-back";

const report = {
	branch: "grok/NAY-100-first-msg",
	network: "one",
	steps: [],
	pageErrors: [],
	console: [],
};

function note(step, extra = {}) {
	report.steps.push({ step, ...extra });
	process.stdout.write(`${step} ${JSON.stringify(extra)}\n`);
}

function kindCount(relay, kind) {
	return relay.stored().filter((event) => event.kind === kind).length;
}

async function shot(page, name) {
	const file = path.join(SHOTS, `${name}.png`);
	await page.screenshot({ path: file, fullPage: true }).catch((err) => {
		note("shot-failed", { name, message: String(err?.message ?? err) });
	});
	return file;
}

async function unlockIfNeeded(page) {
	const back = page.getByRole("heading", { name: "Welcome back" });
	const shown = await back.waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
	if (!shown) return false;
	await page.getByLabel("Password for this space").fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in to Ugolok" }).click();
	return true;
}

async function waitReady(page) {
	await page.getByRole("button", { name: "Contacts" }).first().waitFor({ timeout: 20000 });
}

async function sendText(page, text) {
	const composer = page.getByRole("textbox", { name: "Message" });
	await expect(async () => {
		await composer.fill(text);
		await page.waitForTimeout(300);
		await expect(composer).toHaveValue(text, { timeout: 500 });
	}).toPass({ timeout: 15000 });
	await page.getByRole("button", { name: "Send", exact: true }).click();
}

async function openChat(page, peerName) {
	await page.getByRole("button", { name: "Chats" }).first().click();
	const row = page.getByRole("button", { name: `Open chat with ${peerName}` });
	await expect(row).toBeVisible({ timeout: 20000 });
	await row.click();
}

async function surface(page, peerName) {
	await page.getByRole("button", { name: "Chats" }).first().click();
	const open = await page.getByRole("button", { name: `Open chat with ${peerName}` }).count();
	const accept = await page.getByRole("button", { name: "Accept", exact: true }).count();
	const startOver = await page.getByRole("button", { name: "Start over", exact: true }).count();
	const decline = await page.getByRole("button", { name: "Decline", exact: true }).count();
	const hello = await page.getByText(HELLO, { exact: true }).count();
	const oldText = await page.getByText(OLD, { exact: true }).count();
	const fresh = await page.getByText(FRESH, { exact: true }).count();
	return { open, accept, startOver, decline, hello, oldText, fresh };
}

function attachConsole(page, label) {
	page.on("console", (msg) => {
		if (msg.type() !== "warning" && msg.type() !== "error") return;
		const text = msg.text().replace(/[0-9a-f]{8,}/gi, "…");
		if (!/welcome|tomb|generation|device|mls|групп|приглаш|не удалось/i.test(text)) return;
		report.console.push({ label, type: msg.type(), text: text.slice(0, 240) });
	});
}

async function dropOwnKeyPackage(page) {
	return page.evaluate(async () => {
		await new Promise((resolve, reject) => {
			const req = indexedDB.open("ugolok");
			req.onerror = () => reject(req.error);
			req.onsuccess = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains("ownKeyPackage")) {
					db.close();
					reject(new Error("ownKeyPackage missing"));
					return;
				}
				const tx = db.transaction("ownKeyPackage", "readwrite");
				const store = tx.objectStore("ownKeyPackage");
				const countReq = store.count();
				countReq.onsuccess = () => {
					store.clear();
				};
				tx.oncomplete = () => {
					const n = countReq.result;
					db.close();
					resolve(n);
				};
				tx.onerror = () => reject(tx.error);
			};
		});
	});
}

async function countText(page, text) {
	return page.getByText(text, { exact: true }).count();
}

async function main() {
	mkdirSync(SHOTS, { recursive: true });
	const stack = await startStack();
	report.baseUrl = stack.baseUrl;
	report.relayPort = Number(process.env.E2E_RELAY_PORT || 17777);
	try {
		const left = await stack.newDevice("nay100a");
		const right = await stack.newDevice("nay100b");
		attachConsole(left, "nay100a");
		attachConsole(right, "nay100b");
		const npubLeft = await register(left, "nay100a");
		const npubRight = await register(right, "nay100b");
		const hexLeft = decode(npubLeft).data;
		const hexRight = decode(npubRight).data;
		const leftIsCommitter = isCommitter(hexLeft, hexRight);
		const deleter = leftIsCommitter ? left : right;
		const peer = leftIsCommitter ? right : left;
		const deleterName = leftIsCommitter ? "nay100a" : "nay100b";
		const peerName = leftIsCommitter ? "nay100b" : "nay100a";
		const peerNpub = leftIsCommitter ? npubRight : npubLeft;
		note("roles", { deleterName, peerName, deleterIsCommitter: true });

		await deleter.getByRole("button", { name: "Contacts" }).first().click();
		await deleter.getByRole("button", { name: "Add", exact: true }).click();
		await deleter.getByPlaceholder("npub or hex key").fill(peerNpub);
		await deleter.getByRole("button", { name: "Send request" }).click();
		await peer.getByRole("button", { name: "Requests" }).first().click();
		await expect(peer.getByRole("button", { name: "Accept", exact: true })).toBeVisible({ timeout: 20000 });
		await peer.getByRole("button", { name: "Accept", exact: true }).click();
		const firstOpen = deleter.getByRole("button", { name: `Open chat with ${peerName}` });
		await expect(firstOpen).toBeVisible({ timeout: 15000 });
		await firstOpen.click();
		await sendText(deleter, HELLO);
		await expect(deleter.getByText(HELLO, { exact: true }).first()).toBeVisible({ timeout: 15000 });
		await openChat(peer, deleterName);
		await expect(peer.getByText(HELLO, { exact: true }).first()).toBeVisible({ timeout: 15000 });
		note("chat-established", kindSnapshot(stack));

		await deleter.getByRole("button", { name: "Chats" }).first().click();
		const row = deleter.locator("li", { has: deleter.getByRole("button", { name: `Open chat with ${peerName}` }) });
		await row.hover();
		await deleter.getByRole("button", { name: `Delete conversation with ${peerName}` }).click();
		await deleter.getByRole("button", { name: "Delete conversation", exact: true }).click();
		await expect(deleter.getByRole("button", { name: `Open chat with ${peerName}` })).toHaveCount(0, { timeout: 10000 });
		const afterDelete = await surface(deleter, peerName);
		note("after-delete", afterDelete);

		const beforeKinds = kindSnapshot(stack);
		const dropped = await dropOwnKeyPackage(deleter);
		note("dropped-key-package", { rows: dropped });
		await deleter.reload({ waitUntil: "load" });
		const askedPassword = await unlockIfNeeded(deleter);
		await waitReady(deleter);
		note("reopened", { askedPassword });
		const republished = await waitForKind(stack, 443, beforeKinds.k443 + 1, 20000);
		note("key-package-republish", { before: beforeKinds, after: republished });

		await openChat(peer, deleterName);
		await sendText(peer, OLD);
		await expect(peer.getByText(OLD, { exact: true }).first()).toBeVisible({ timeout: 15000 });
		const afterOld = await waitForKind(stack, 1059, beforeKinds.k1059 + 1, 25000);
		await deleter.waitForTimeout(3000);
		const resurrect = await surface(deleter, peerName);
		note("after-old-welcome", { kinds: afterOld, ui: resurrect, welcomeDelta: afterOld.k1059 - beforeKinds.k1059 });
		await shot(deleter, "03-after-old");

		await deleter.getByRole("button", { name: "Contacts" }).first().click();
		await deleter.getByRole("button", { name: `Open chat with ${peerName}` }).click();
		await sendText(deleter, FRESH);
		await expect(deleter.getByText(FRESH, { exact: true }).first()).toBeVisible({ timeout: 20000 });
		await openChat(peer, deleterName);
		const peerSawFresh = await peer.getByText(FRESH, { exact: true }).first().waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
		note("peer-saw-fresh", { peerSawFresh });

		await sendText(peer, REPLY);
		await openChat(deleter, peerName);
		const deleterSawReply = await deleter.getByText(REPLY, { exact: true }).first().waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
		await sendText(deleter, LATER);
		const peerSawLater = await peer.getByText(LATER, { exact: true }).first().waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
		const deleterOld = await countText(deleter, OLD);
		const deleterHello = await countText(deleter, HELLO);
		note("both-ways", { deleterSawReply, peerSawLater, deleterOld, deleterHello });
		await shot(deleter, "04-both-ways");
		await shot(peer, "04-peer");

		await deleter.reload({ waitUntil: "load" });
		await peer.reload({ waitUntil: "load" });
		const deleterUnlocked = await unlockIfNeeded(deleter);
		const peerUnlocked = await unlockIfNeeded(peer);
		await waitReady(deleter);
		await waitReady(peer);
		await openChat(deleter, peerName);
		await openChat(peer, deleterName);
		const deleterFreshAfterRestart = await deleter.getByText(FRESH, { exact: true }).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
		const deleterReplyAfterRestart = await deleter.getByText(REPLY, { exact: true }).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
		const peerLaterAfterRestart = await peer.getByText(LATER, { exact: true }).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
		const afterRestart = {
			deleterUnlocked,
			peerUnlocked,
			fresh: deleterFreshAfterRestart,
			reply: deleterReplyAfterRestart,
			later: peerLaterAfterRestart,
			hello: await countText(deleter, HELLO),
			old: await countText(deleter, OLD),
		};
		note("after-restart", afterRestart);

		// Офлайн только у отправителя: браузер рвёт сокет, сообщение остаётся в очереди,
		// событие online будит транспорт. Одновременный terminate обоих сокетов этим
		// шагом не проверяется — там гонка «кто раньше переподписался».
		await deleter.context().setOffline(true);
		await deleter.waitForTimeout(1500);
		await sendText(deleter, BACK);
		const queuedLocally = await countText(deleter, BACK);
		await deleter.context().setOffline(false);
		const peerSawBack = await peer.getByText(BACK, { exact: true }).first().waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
		note("after-offline", { peerSawBack, queuedLocally, kinds: kindSnapshot(stack) });
		await shot(deleter, "05-deleter-offline");
		await shot(peer, "05-after-offline");

		report.pageErrors = stack.pageErrors.slice();
		report.ok = {
			oldChatStayedGone: resurrect.open === 0 && resurrect.accept === 0 && resurrect.startOver === 0 && resurrect.decline === 0 && resurrect.oldText === 0 && resurrect.hello === 0,
			welcomeWasSent: afterOld.k1059 > beforeKinds.k1059,
			keyPackageRepublished: republished.k443 > beforeKinds.k443,
			newChatOnDeleter: deleterHello === 0 && deleterOld === 0,
			newChatOnPeer: peerSawFresh,
			bothWays: deleterSawReply && peerSawLater,
			restartKeptNewChat: afterRestart.fresh && afterRestart.reply && afterRestart.later && afterRestart.hello === 0 && afterRestart.old === 0,
			offlineThenOnline: peerSawBack,
		};
	} catch (err) {
		report.error = String(err?.stack ?? err?.message ?? err);
		note("failed", { message: String(err?.message ?? err) });
	} finally {
		writeFileSync(RESULT, JSON.stringify(report, null, 2));
		await stack.stop();
	}
	if (report.error || (report.ok && Object.values(report.ok).some((value) => value !== true))) process.exitCode = 1;
}

function kindSnapshot(stack) {
	return {
		k443: kindCount(stack.relay, 443),
		k1059: kindCount(stack.relay, 1059),
		k445: kindCount(stack.relay, 445),
	};
}

async function waitForKind(stack, kind, min, timeoutMs) {
	const start = Date.now();
	let snap = kindSnapshot(stack);
	while (Date.now() - start < timeoutMs) {
		snap = kindSnapshot(stack);
		const value = kind === 443 ? snap.k443 : kind === 1059 ? snap.k1059 : snap.k445;
		if (value >= min) return snap;
		await new Promise((r) => setTimeout(r, 250));
	}
	return snap;
}

await main();
