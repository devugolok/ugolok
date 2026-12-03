import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldForward, buildForwardPayload, forward, resetPushWindows, PUSH_RELEVANT_KINDS, PUSH_EVENT_DEDUP_MS } from "../server/strfry/push-forward.mjs";

// Э-PUSH П0.3(Б)/П1.2 — pushbridge/matcher.go на другой стороне ожидает
// ровно {kind, tags}; эти тесты — контракт на границе JS→Go, менять оба
// файла синхронно, если формат когда-нибудь изменится.

test("shouldForward — только категории из матрицы П0.1 (gift wrap, MLS, звонки)", () => {
	assert.equal(shouldForward({ kind: 1059 }), true);
	assert.equal(shouldForward({ kind: 445 }), true);
	assert.equal(shouldForward({ kind: 20075 }), true);
});

test("shouldForward — каналы и прочее не пересылаются (В2 по умолчанию)", () => {
	assert.equal(shouldForward({ kind: 30060 }), false);
	assert.equal(shouldForward({ kind: 1 }), false);
	assert.equal(shouldForward({ kind: 30073 }), false);
});

test("PUSH_RELEVANT_KINDS содержит ровно три ожидаемых kind'а", () => {
	assert.deepEqual([...PUSH_RELEVANT_KINDS].sort((a, b) => a - b), [445, 1059, 20075]);
});

test("buildForwardPayload — только kind, tags и created_at, ничего больше (ИП3: без pubkey/content/id/sig)", () => {
	const event = {
		id: "e".repeat(64),
		pubkey: "p".repeat(64),
		kind: 1059,
		tags: [["p", "recipient-hex"]],
		content: "зашифрованная тайна",
		sig: "s".repeat(128),
		created_at: 1700000000,
	};
	const payload = buildForwardPayload(event);
	assert.deepEqual(Object.keys(payload).sort(), ["created_at", "kind", "tags"]);
	assert.equal(payload.kind, 1059);
	assert.equal(payload.created_at, 1700000000);
	assert.deepEqual(payload.tags, [["p", "recipient-hex"]]);
});

test("buildForwardPayload — отсутствующие tags не падают (пустой массив)", () => {
	assert.deepEqual(buildForwardPayload({ kind: 445 }).tags, []);
});

test("buildForwardPayload — нецелый/отсутствующий created_at не пересылается", () => {
	assert.equal("created_at" in buildForwardPayload({ kind: 445, tags: [] }), false);
	assert.equal("created_at" in buildForwardPayload({ kind: 445, tags: [], created_at: "1" }), false);
});

test("forward — без url/token ничего не делает (ИП6: остров без push себя не выдаёт)", () => {
	let called = false;
	forward({ kind: 1059, tags: [] }, { url: "", token: "", fetchImpl: () => { called = true; } });
	assert.equal(called, false);
});

test("forward — нерелевантный kind не вызывает fetch", () => {
	let called = false;
	forward({ kind: 1, tags: [] }, { url: "http://bridge/internal/event", token: "t", fetchImpl: () => { called = true; } });
	assert.equal(called, false);
});

test("forward — релевантный kind с настроенным мостом вызывает fetch с ожидаемым телом и заголовком", () => {
	let capturedUrl, capturedOpts;
	const fakeFetch = (url, opts) => {
		capturedUrl = url;
		capturedOpts = opts;
		return Promise.resolve({ ok: true });
	};
	forward(
		{ kind: 20075, tags: [["p", "callee"]], pubkey: "should-not-leak" },
		{ url: "http://bridge.internal/internal/event", token: "secret-token", fetchImpl: fakeFetch },
	);
	assert.equal(capturedUrl, "http://bridge.internal/internal/event");
	assert.equal(capturedOpts.method, "POST");
	assert.equal(capturedOpts.headers.Authorization, "Bearer secret-token");
	const body = JSON.parse(capturedOpts.body);
	assert.deepEqual(body, { kind: 20075, tags: [["p", "callee"]] });
	assert.equal(body.pubkey, undefined);
});

test("forward — не возвращает промис вызывающему (строго асинхронно, П0.3)", () => {
	const result = forward(
		{ kind: 1059, tags: [] },
		{ url: "http://bridge.internal/internal/event", token: "t", fetchImpl: () => Promise.resolve({ ok: true }) },
	);
	assert.equal(result, undefined);
});

test("forward — 31-й пуш одной группы за минуту не уходит на мост", () => {
	resetPushWindows();
	let calls = 0;
	const event = { kind: 445, tags: [["h", "group-limit"]] };
	const opts = { url: "http://bridge/internal/event", token: "t", now: 5_000, fetchImpl: () => { calls += 1; return Promise.resolve({ ok: true }); } };
	for (let i = 0; i < 30; i++) forward(event, opts);
	forward(event, opts);
	assert.equal(calls, 30);
});

test("forward — сбой fetch проглатывается, не бросает исключение синхронно (ИП7)", () => {
	assert.doesNotThrow(() => {
		forward(
			{ kind: 1059, tags: [] },
			{
				url: "http://bridge.internal/internal/event",
				token: "t",
				fetchImpl: () => Promise.reject(new Error("bridge is down")),
			},
		);
	});
});

function mls(id, h = "group-dedup") {
	return { id, kind: 445, tags: [["h", h]], created_at: 1700000000, pubkey: "p".repeat(64), content: "secret", sig: "s".repeat(128) };
}

test("forward — повтор того же id после успеха не вызывает fetch второй раз и не кладёт id в тело", async () => {
	resetPushWindows();
	let calls = 0;
	let body;
	const opts = {
		url: "http://bridge/internal/event",
		token: "t",
		now: 1_000,
		fetchImpl: (_url, o) => {
			calls += 1;
			body = JSON.parse(o.body);
			return Promise.resolve({ ok: true });
		},
	};
	forward(mls("a".repeat(64)), opts);
	await Promise.resolve();
	forward(mls("a".repeat(64)), opts);
	assert.equal(calls, 1);
	assert.deepEqual(Object.keys(body).sort(), ["created_at", "kind", "tags"]);
	assert.equal(body.id, undefined);
});

test("forward — два разных id одной группы и секунды уходят оба", async () => {
	resetPushWindows();
	let calls = 0;
	const opts = {
		url: "http://bridge/internal/event",
		token: "t",
		now: 2_000,
		fetchImpl: () => {
			calls += 1;
			return Promise.resolve({ ok: true });
		},
	};
	forward(mls("b".repeat(64)), opts);
	forward(mls("c".repeat(64)), opts);
	await Promise.resolve();
	assert.equal(calls, 2);
});

test("forward — два вызова одного id без ожидания дают один fetch", () => {
	resetPushWindows();
	let calls = 0;
	const pending = [];
	const opts = {
		url: "http://bridge/internal/event",
		token: "t",
		now: 3_000,
		fetchImpl: () => {
			calls += 1;
			return new Promise((resolve) => pending.push(resolve));
		},
	};
	const event = mls("d".repeat(64));
	forward(event, opts);
	forward(event, opts);
	assert.equal(calls, 1);
	assert.equal(pending.length, 1);
	pending[0]({ ok: true });
});

test("forward — после отказа моста повтор того же id ходит снова", async () => {
	resetPushWindows();
	let calls = 0;
	const opts = {
		url: "http://bridge/internal/event",
		token: "t",
		now: 4_000,
		fetchImpl: () => {
			calls += 1;
			return Promise.reject(new Error("bridge is down"));
		},
	};
	forward(mls("e".repeat(64)), opts);
	await new Promise((resolve) => setImmediate(resolve));
	forward(mls("e".repeat(64)), opts);
	assert.equal(calls, 2);
});

test("forward — повтор id не сжигает минутный лимит группы", async () => {
	resetPushWindows();
	let calls = 0;
	const opts = {
		url: "http://bridge/internal/event",
		token: "t",
		now: 5_000,
		fetchImpl: () => {
			calls += 1;
			return Promise.resolve({ ok: true });
		},
	};
	forward(mls("f".repeat(64), "limit-group"), opts);
	await Promise.resolve();
	for (let i = 0; i < 40; i++) forward(mls("f".repeat(64), "limit-group"), opts);
	assert.equal(calls, 1);
	for (let i = 0; i < 29; i++) forward(mls(`${i}`.padStart(64, "0"), "limit-group"), opts);
	assert.equal(calls, 30);
	forward(mls("9".repeat(64), "limit-group"), opts);
	assert.equal(calls, 30);
});

test("forward — тот же id после окна дедупа уходит снова", async () => {
	resetPushWindows();
	let calls = 0;
	const event = mls("1".repeat(64));
	const base = {
		url: "http://bridge/internal/event",
		token: "t",
		fetchImpl: () => {
			calls += 1;
			return Promise.resolve({ ok: true });
		},
	};
	forward(event, { ...base, now: 10_000 });
	await Promise.resolve();
	forward(event, { ...base, now: 10_000 + PUSH_EVENT_DEDUP_MS - 1 });
	assert.equal(calls, 1);
	forward(event, { ...base, now: 10_000 + PUSH_EVENT_DEDUP_MS });
	assert.equal(calls, 2);
});

test("forward — ответ моста не ok не запоминается, повтор id ходит снова", async () => {
	resetPushWindows();
	let calls = 0;
	const opts = {
		url: "http://bridge/internal/event",
		token: "t",
		now: 6_000,
		fetchImpl: () => {
			calls += 1;
			return Promise.resolve({ ok: false, status: 503 });
		},
	};
	forward(mls("7".repeat(64)), opts);
	await Promise.resolve();
	forward(mls("7".repeat(64)), opts);
	assert.equal(calls, 2);
});

test("forward — синхронный бросок fetch не выходит наружу и не залипает id", () => {
	resetPushWindows();
	let calls = 0;
	const opts = {
		url: "http://bridge/internal/event",
		token: "t",
		now: 7_000,
		fetchImpl: () => {
			calls += 1;
			throw new Error("sync");
		},
	};
	const event = mls("8".repeat(64));
	assert.doesNotThrow(() => forward(event, opts));
	assert.equal(calls, 1);
	assert.doesNotThrow(() => forward(event, opts));
	assert.equal(calls, 2);
});
