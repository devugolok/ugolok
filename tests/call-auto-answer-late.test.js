import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { armAutoAnswer, clearAutoAnswer, consumeAutoAnswer, AUTO_ANSWER_WINDOW_MS } from "../src/domain/auth/call-unlock.js";
import { armIncomingAutoAnswer, callState, rememberNativeCallCommand } from "../src/ui/signals/call.js";

const IDLE = { name: "IDLE", role: null, sessionId: null, peerPubkey: null, polite: null, restartCount: 0, reason: null };

test("armIncomingAutoAnswer до runtime не сжигает окно, даже если снимок уже гудит", () => {
	const prev = callState.value;
	try {
		clearAutoAnswer();
		callState.value = { ...IDLE, name: "INCOMING_RINGING" };
		const now = 1_700_000_000_000;
		armIncomingAutoAnswer(now);
		assert.equal(consumeAutoAnswer(now), true);
	} finally {
		clearAutoAnswer();
		callState.value = prev ?? IDLE;
	}
});

test("отказ до входа гасит окно, следующий offer сам не берётся", () => {
	clearAutoAnswer();
	armAutoAnswer(1_000, AUTO_ANSWER_WINDOW_MS);
	rememberNativeCallCommand("reject");
	assert.equal(consumeAutoAnswer(1_000), false);
	clearAutoAnswer();
});

test("уже идущий гудок снимается сразу, холодный старт ждёт переход", () => {
	const src = readFileSync(new URL("../src/ui/signals/call.js", import.meta.url), "utf8");
	assert.match(src, /if \(runtime && callState\.value\?\.name === "INCOMING_RINGING" && consumeAutoAnswer\(now\)\) \{\s*runtime\.accept\(\);/s);
});
