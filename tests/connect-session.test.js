import { test } from "node:test";
import assert from "node:assert/strict";
import { createConnectSession } from "../src/ui/signals/connect-session.js";

test("P1: второй вход того же pubkey присоединяется к первому connect и не пишет второй пул", async () => {
	const session = createConnectSession();
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const pools = [];

	function start(label) {
		const decision = session.begin(label, false);
		if (decision.action === "join") return decision.promise;
		assert.equal(decision.action, "start");
		session.bump();
		const epoch = session.token();
		const run = (async () => {
			await gate;
			if (!session.isLive(epoch)) return "stale";
			pools.push(label);
			return "wrote";
		})();
		return session.track(label, run);
	}

	const first = start("pk");
	const second = start("pk");
	assert.equal(first, second);
	release();
	assert.equal(await first, "wrote");
	assert.deepEqual(pools, ["pk"]);
});

test("P1: bump гасит старый token, новый connect пишет пул один", async () => {
	const session = createConnectSession();
	let releaseOld;
	const oldGate = new Promise((resolve) => {
		releaseOld = resolve;
	});
	const pools = [];

	session.bump();
	const oldEpoch = session.token();
	const oldRun = (async () => {
		await oldGate;
		if (!session.isLive(oldEpoch)) return;
		pools.push("old");
	})();
	session.track("pk", oldRun);

	session.bump();
	const newEpoch = session.token();
	const newRun = (async () => {
		if (!session.isLive(newEpoch)) return;
		pools.push("new");
	})();
	session.track("pk", newRun);

	releaseOld();
	await oldRun;
	await newRun;
	assert.equal(session.isLive(oldEpoch), false);
	assert.equal(session.isLive(newEpoch), true);
	assert.deepEqual(pools, ["new"]);
});

test("P1: готовое соединение того же pubkey не стартует новый сеанс", async () => {
	const session = createConnectSession();
	const epoch = session.token();
	await session.track("pk", Promise.resolve().then(() => session.markReady(epoch)));
	assert.equal(session.phase(), "ready");
	assert.equal(session.begin("pk", true).action, "ready");
	assert.equal(session.begin("other", false).action, "start");
});

test("дыра входа: connect() упал, пул жив — не «ready», а новый вход (start); needsLogin", async () => {
	const session = createConnectSession();
	await session.track("pk", Promise.reject(new Error("таймаут 8 с"))).catch(() => {});
	assert.equal(session.phase(), "failed");
	assert.equal(session.begin("pk", true).action, "start", "пул есть и подключён, но вход не завершён");
	assert.equal(session.needsLogin("pk"), true);
	assert.equal(session.needsLogin("другой"), false);
});

test("дыра входа: connect() вернулся посреди шагов без markReady — тоже failed", async () => {
	const session = createConnectSession();
	await session.track("pk", Promise.resolve());
	assert.equal(session.phase(), "failed");
	assert.equal(session.begin("pk", true).action, "start");
});

test("фаза: пока вход идёт — connecting и join; markReady чужого поколения не засчитывается; bump — idle", async () => {
	const session = createConnectSession();
	const stale = session.token();
	session.bump();
	let release;
	const p = session.track("pk", new Promise((r) => (release = r)));
	assert.equal(session.phase(), "connecting");
	assert.equal(session.needsLogin("pk"), false);
	assert.equal(session.begin("pk", true).action, "join");
	session.markReady(stale);
	release();
	await p;
	assert.equal(session.phase(), "failed", "markReady старого поколения не делает вход готовым");
	session.bump();
	assert.equal(session.phase(), "idle");
});
