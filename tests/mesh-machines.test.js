// «Быстрая связь»: автоматы ребра голосовой сетки и вида участника (docs/fsm.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMachine } from "../src/core/fsm/fsm.js";
import { checkMachine } from "../src/core/fsm/check.js";
import { EDGE_MACHINE, PEER_VOICE_VIEW, peerVoiceView, BROKEN_BANNER_AFTER_ATTEMPTS } from "../src/domain/rooms/adapters/mesh-supervisor.js";

test("таблицы ребра и вида участника проходят проверку", () => {
	assert.deepEqual(checkMachine(EDGE_MACHINE), []);
	assert.deepEqual(checkMachine(PEER_VOICE_VIEW), []);
});

test("ребро: live сбрасывает попытки; broken до паузы ждёт, после — пересоздаётся; RETRY; CLOSE — конец", () => {
	const edge = { attempts: 3, nextAttemptAt: 100 };
	const reopened = [];
	const m = createMachine(EDGE_MACHINE, { context: edge, strict: true });
	const tick = (phase, now) => m.send("TICK", { phase, now, reopen: () => reopened.push(now) });
	tick("live", 10);
	assert.equal(m.current, "live");
	assert.equal(edge.attempts, 0);
	tick("broken", 50);
	assert.equal(m.current, "broken");
	assert.deepEqual(reopened, []);
	tick("broken", 100);
	assert.equal(m.current, "opening");
	assert.deepEqual(reopened, [100]);
	tick("recovering", 120);
	assert.equal(m.current, "recovering");
	m.send("RETRY", { reopen: () => reopened.push("retry") });
	assert.equal(m.current, "opening");
	assert.deepEqual(reopened, [100, "retry"]);
	m.send("CLOSE");
	assert.equal(m.current, "closed");
	assert.equal(tick("broken", 999).kind, "ignored");
	assert.equal(m.send("RETRY", { reopen: () => reopened.push("x") }).kind, "ignored");
	assert.deepEqual(reopened, [100, "retry"]);
});

test("вид участника: opening — «подключаемся…»; отказ — тоже, а с 4-й попытки — «вас не слышно»; live — ничего", () => {
	assert.equal(peerVoiceView({ phase: "opening", attempts: 0 }), "connecting");
	assert.equal(peerVoiceView({ phase: "recovering", attempts: BROKEN_BANNER_AFTER_ATTEMPTS - 1 }), "connecting");
	assert.equal(peerVoiceView({ phase: "broken", attempts: BROKEN_BANNER_AFTER_ATTEMPTS }), "lost");
	assert.equal(peerVoiceView({ phase: "recovering", attempts: 9 }), "lost");
	assert.equal(peerVoiceView({ phase: "opening", attempts: 9 }), "connecting");
	assert.equal(peerVoiceView({ phase: "live", attempts: 9 }), "quiet");
	assert.equal(peerVoiceView(undefined), "quiet");
});
