// Резервные адреса relay (docs/config.md, «relayCandidates»): основной адрес не отвечает — приложение
// само переходит на запасной, ничего не показывая человеку, кроме строки в «Диагностике».
// Настоящая сборка в Chrome; отказы: порт без слушателя (отказ в соединении) и «чёрная дыра» (молчит).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { expect } from "playwright/test";
import { startStack, register, openDiagnostics } from "./stack.mjs";

const BASE = Number(process.env.E2E_RELAY_PORT || 17777);
const PRIMARY = BASE + 20;
const BACKUP = BASE + 21;
const HOLE = BASE + 22;

function candidatesConfig(logicalPort, backupPort) {
	return JSON.stringify({ relayCandidates: { [`ws://127.0.0.1:${logicalPort}`]: [`ws://127.0.0.1:${backupPort}`] } });
}

async function waitStored(stack, min, ms = 20_000) {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		if (stack.relay.stored().length >= min) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`на relay не появилось ${min} событий за ${ms} мс (есть ${stack.relay.stored().length})`);
}

describe("основной адрес relay недоступен (порт закрыт)", () => {
	let stack;
	before(async () => {
		stack = await startStack({ logicalRelayPort: PRIMARY, bridgePorts: [BACKUP] });
		stack.writeOutFile("config.json", candidatesConfig(PRIMARY, BACKUP));
	});
	after(async () => {
		await stack?.stop();
	});

	test("регистрация доходит до relay через запасной адрес, «Диагностика» показывает запасной", async () => {
		const page = await stack.newDevice("primary-down");
		await register(page, "alice");
		await waitStored(stack, 1);
		await openDiagnostics(page);
		await expect(page.getByText("Relay addresses")).toBeVisible();
		await expect(page.getByText("Connected via a backup address")).toBeVisible({ timeout: 15_000 });
		assert.deepEqual(stack.pageErrors, []);
	});

	test("память выбора записывает отказ основного адреса", async () => {
		const page = await stack.newDevice("primary-down-2");
		const stored = await page.evaluate(() => localStorage.getItem("ugolok.endpointHealth.v1"));
		// новый контекст — чистая память; убеждаемся, что тест не зависит от прошлого
		assert.equal(stored, null);
		await register(page, "bob");
		const mem = await page.evaluate(() => JSON.parse(localStorage.getItem("ugolok.endpointHealth.v1") || "{}"));
		assert.ok(JSON.stringify(mem).includes(String(PRIMARY)), "в памяти выбора должен быть основной адрес с отказом");
	});
});

describe("основной адрес relay — «чёрная дыра» (принимает соединение и молчит)", () => {
	let stack;
	before(async () => {
		stack = await startStack({ logicalRelayPort: HOLE, blackHolePort: HOLE, bridgePorts: [BACKUP] });
		stack.writeOutFile("config.json", candidatesConfig(HOLE, BACKUP));
	});
	after(async () => {
		await stack?.stop();
	});

	test("через ~6 с приложение уходит на запасной адрес и работает", async () => {
		const page = await stack.newDevice("black-hole");
		await register(page, "carol");
		await waitStored(stack, 1, 30_000);
		await openDiagnostics(page);
		await expect(page.getByText("Connected via a backup address")).toBeVisible({ timeout: 20_000 });
		assert.deepEqual(stack.pageErrors, []);
	});
});
