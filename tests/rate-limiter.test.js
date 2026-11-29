import { test } from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter } from "../src/domain/content/rate-limiter.js";

test("tryAction: первый вызов для actionType всегда true", () => {
	const limiter = createRateLimiter(5000);
	assert.equal(limiter.tryAction("post", 1000), true);
});

test("tryAction: повторный вызов в пределах окна -> false", () => {
	const limiter = createRateLimiter(5000);
	assert.equal(limiter.tryAction("post", 1000), true);
	assert.equal(limiter.tryAction("post", 1000 + 4999), false);
});

test("tryAction: вызов РОВНО на границе окна (=windowMs) -> true (граница)", () => {
	const limiter = createRateLimiter(5000);
	assert.equal(limiter.tryAction("post", 1000), true);
	assert.equal(limiter.tryAction("post", 1000 + 5000), true);
});

test("tryAction: разные actionType не блокируют друг друга", () => {
	const limiter = createRateLimiter(5000);
	assert.equal(limiter.tryAction("post", 1000), true);
	assert.equal(limiter.tryAction("comment", 1000), true, "другой actionType — своё окно");
});

test("tryAction: отклонённая попытка НЕ сдвигает окно (иначе спам-клики продлевали бы блокировку бесконечно)", () => {
	const limiter = createRateLimiter(5000);
	assert.equal(limiter.tryAction("post", 1000), true);
	assert.equal(limiter.tryAction("post", 2000), false); // отклонён, lastActionAt остаётся 1000
	assert.equal(limiter.tryAction("post", 6000), true, "окно считается от ПЕРВОГО успеха (1000), не от отклонённой попытки (2000)");
});

test("comment и react: до 3 действий за 5 с, четвёртое отклоняется", () => {
	for (const kind of ["comment", "react"]) {
		const limiter = createRateLimiter();
		assert.equal(limiter.tryAction(kind, 1000), true);
		assert.equal(limiter.tryAction(kind, 1500), true);
		assert.equal(limiter.tryAction(kind, 2000), true);
		assert.equal(limiter.tryAction(kind, 2500), false, `${kind}: четвёртое за окно`);
	}
});

test("скользящее окно: место освобождается, когда самое раннее действие выходит из 5 с", () => {
	const limiter = createRateLimiter();
	limiter.tryAction("comment", 1000);
	limiter.tryAction("comment", 2000);
	limiter.tryAction("comment", 3000);
	assert.equal(limiter.tryAction("comment", 5999), false);
	assert.equal(limiter.tryAction("comment", 6000), true, "1000 вышло из окна");
	assert.equal(limiter.tryAction("comment", 6500), false, "в окне 2000, 3000, 6000");
	assert.equal(limiter.tryAction("comment", 7000), true, "2000 вышло из окна");
});

test("отклонённые попытки не занимают места в окне", () => {
	const limiter = createRateLimiter();
	for (const at of [0, 100, 200]) limiter.tryAction("react", at);
	for (let at = 300; at < 5000; at += 100) assert.equal(limiter.tryAction("react", at), false);
	assert.equal(limiter.tryAction("react", 5000), true);
});

test("лайк → снять → лайк подряд (сердечко комментария) проходит", () => {
	const limiter = createRateLimiter();
	assert.equal(limiter.tryAction("react", 0), true);
	assert.equal(limiter.tryAction("react", 400), true);
	assert.equal(limiter.tryAction("react", 800), true);
});

test("пост и общий чат — по-прежнему одно действие за 5 с", () => {
	const limiter = createRateLimiter();
	assert.equal(limiter.tryAction("post", 0), true);
	assert.equal(limiter.tryAction("post", 1000), false);
	assert.equal(limiter.tryAction("chat", 0), true);
	assert.equal(limiter.tryAction("chat", 1000), false);
});

test("maxPerWindow числом — один лимит для всех видов", () => {
	const limiter = createRateLimiter(5000, 2);
	assert.equal(limiter.tryAction("post", 0), true);
	assert.equal(limiter.tryAction("post", 1), true);
	assert.equal(limiter.tryAction("post", 2), false);
});
