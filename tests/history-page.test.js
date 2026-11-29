import "fake-indexeddb/auto";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { stepHistoryPage, pullHistoryPages } from "../src/core/sync/history-page.js";
import { backfillHistory } from "../src/core/sync/history-backfill.js";

before(async () => {
	await db.open();
});
after(() => db.close());

test("короткая страница — более старого нет", () => {
	const seen = new Set();
	const step = stepHistoryPage(
		[
			{ id: "a", created_at: 10 },
			{ id: "b", created_at: 9 },
		],
		{ pageSize: 500, seen },
	);
	assert.equal(step.done, true);
	assert.deepEqual(step.fresh.map((e) => e.id), ["a", "b"]);
});

test("полная страница продолжает с самого старого created_at включительно", () => {
	const seen = new Set();
	const step = stepHistoryPage(
		[
			{ id: "n", created_at: 20 },
			{ id: "o", created_at: 10 },
		],
		{ pageSize: 2, seen },
	);
	assert.equal(step.done, false);
	assert.equal(step.nextUntil, 10);
	assert.equal(step.fresh.length, 2);
});

test("полная страница без новых id шагает на секунду назад", () => {
	const seen = new Set(["a"]);
	const step = stepHistoryPage([{ id: "a", created_at: 10 }], { pageSize: 1, seen, prevUntil: 10 });
	assert.equal(step.done, false);
	assert.equal(step.nextUntil, 9);
	assert.equal(step.fresh.length, 0);
});

test("pullHistoryPages идёт назад с перекрытием и останавливается на короткой странице", async () => {
	const pages = [
		[
			{ id: "a", created_at: 30 },
			{ id: "b", created_at: 20 },
		],
		[
			{ id: "b", created_at: 20 },
			{ id: "c", created_at: 10 },
		],
	];
	let i = 0;
	const untils = [];
	const got = [];
	const result = await pullHistoryPages(
		async (filter) => {
			untils.push(filter.until);
			return pages[i++] ?? [];
		},
		{ kinds: [1] },
		{ pageSize: 2, onPage: (fresh) => got.push(fresh.map((e) => e.id)) },
	);
	assert.equal(result.exhausted, true);
	assert.deepEqual(got, [["a", "b"], ["c"]]);
	assert.equal(untils[1], 20);
});

test("сбой первой страницы бросает, сбой следующей отдаёт курсор", async () => {
	await assert.rejects(() => pullHistoryPages(async () => {
		throw new Error("timeout");
	}, {}, { throwOnFirstError: true }), /timeout/);
	const result = await pullHistoryPages(
		async (filter) => {
			if (filter.until === 5) throw new Error("later");
			return [
				{ id: "a", created_at: 5 },
				{ id: "b", created_at: 5 },
			];
		},
		{},
		{ pageSize: 2, throwOnFirstError: true },
	);
	assert.equal(result.exhausted, false);
	assert.equal(result.pages, 1);
	assert.equal(result.until, 5);
});

test("backfillHistory не открывает запрос, если хвост уже дочитан", async () => {
	const owner = "o".repeat(64);
	const stream = "mirror:test";
	await db.table("historyCursor").put({ ownerPubkey: owner, stream, until: 10, exhausted: true });
	let called = false;
	const result = await backfillHistory({
		connection: { send() { called = true; } },
		ownerPubkey: owner,
		stream,
		filter: { kinds: [446] },
		onPage() {
			called = true;
		},
	});
	assert.equal(result.exhausted, true);
	assert.equal(called, false);
	await db.table("historyCursor").delete([owner, stream]);
});
