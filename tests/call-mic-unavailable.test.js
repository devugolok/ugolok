import { test } from "node:test";
import assert from "node:assert/strict";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createCallRuntime } from "../src/domain/calls/call-runtime.js";
import { buildCallSignalEvent } from "../src/domain/calls/signaling-adapter.js";
import { reduce } from "../src/domain/calls/call-fsm.js";
import { createMediaController, classifyMicError, micUnavailableError } from "../src/domain/calls/media-controller.js";

// Живой случай 2026-10-20: браузер без микрофона. ACQUIRE_MIC падал, сбой
// глотался, offer уходил без аудио, звонок 15 с висел в «соединении».

function flush() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

const ALICE_PRIV = new Uint8Array(32).fill(21);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB_PRIV = new Uint8Array(32).fill(42);
const BOB_PUB = bytesToHex(getPublicKey(BOB_PRIV));

function domError(name) {
	const e = new Error(name);
	e.name = name;
	return e;
}

function makeRuntime(myPriv, myPub, micErrorName) {
	const calls = [];
	const published = [];
	const stateChanges = [];
	const micEvents = [];
	const timers = new Map();
	let nextId = 0;
	const runtime = createCallRuntime({
		myPubkey: myPub,
		privKey: myPriv,
		publish: async (event) => {
			published.push(event);
			return { ok: true };
		},
		onStateChange: (stateName, reason) => stateChanges.push({ stateName, reason }),
		onMicUnavailable: (info) => micEvents.push(info),
		createMediaController: () => ({
			execute: async (command) => {
				calls.push(command.type);
				if (command.type === "ACQUIRE_MIC" && micErrorName) throw micUnavailableError(domError(micErrorName));
			},
		}),
		setTimeoutImpl: (fn, ms) => {
			const id = ++nextId;
			timers.set(id, { fn, ms });
			return id;
		},
		clearTimeoutImpl: (id) => timers.delete(id),
	});
	return { runtime, calls, published, stateChanges, micEvents, timers };
}

test("classifyMicError: запрет, нет устройства, занято, прочее", () => {
	assert.equal(classifyMicError(domError("NotAllowedError")), "denied");
	assert.equal(classifyMicError(domError("SecurityError")), "denied");
	assert.equal(classifyMicError(domError("NotFoundError")), "no_device");
	assert.equal(classifyMicError(domError("NotReadableError")), "busy");
	assert.equal(classifyMicError(domError("TypeError")), "unknown");
	assert.equal(classifyMicError(undefined), "unknown");
});

test("FSM: OUTGOING_RINGING + MIC_UNAVAILABLE -> ENDED mic_unavailable, без SEND_HANGUP (offer не уходил)", () => {
	const start = reduce({ name: "IDLE" }, { type: "USER_PLACE_CALL", peerPubkey: BOB_PUB, myPubkey: ALICE_PUB, sessionId: "s1" });
	const { state, commands } = reduce(start.state, { type: "MIC_UNAVAILABLE", micError: "denied" });
	assert.equal(state.name, "ENDED");
	assert.equal(state.reason, "mic_unavailable");
	assert.equal(state.micError, "denied");
	const types = commands.map((c) => c.type);
	assert.ok(types.includes("CLOSE_PC"));
	assert.ok(!types.includes("SEND_HANGUP"));
	assert.ok(commands.some((c) => c.type === "CANCEL_TIMER" && c.name === "ring"));
});

test("звонящий без микрофона: offer не создаётся и не публикуется, звонок сразу ENDED mic_unavailable", async () => {
	const { runtime, calls, published, stateChanges, micEvents, timers } = makeRuntime(ALICE_PRIV, ALICE_PUB, "NotFoundError");
	runtime.placeCall(BOB_PUB);
	await flush();
	await flush();
	assert.deepEqual(calls, ["ACQUIRE_MIC", "CLOSE_PC"], "CREATE_OFFER не исполнялся");
	assert.equal(published.length, 0, "собеседнику ничего не ушло");
	assert.equal(runtime.getState().name, "ENDED");
	assert.equal(runtime.getState().reason, "mic_unavailable");
	assert.equal(runtime.getState().micError, "no_device");
	assert.deepEqual(micEvents, [{ role: "caller", micError: "no_device" }]);
	assert.deepEqual(stateChanges, [{ stateName: "ENDED", reason: "mic_unavailable" }], "без «Вызываем…» и без 15 с «соединения»");
	assert.ok(![...timers.values()].some((t) => t.ms === 60000 || t.ms === 30000 || t.ms === 15000), "ни ring-, ни connect-таймера");
});

test("принявший без микрофона: ответ всё равно уходит, звонок идёт, UI получает предупреждение", async () => {
	const { runtime, calls, published, micEvents } = makeRuntime(BOB_PRIV, BOB_PUB, "NotAllowedError");
	runtime.handleIncomingSignal(buildCallSignalEvent(ALICE_PRIV, BOB_PUB, { type: "offer", sessionId: "sess-m", sdp: { type: "offer", sdp: "alice-offer" } }));
	await flush();
	runtime.accept();
	await flush();
	assert.ok(calls.includes("CREATE_ANSWER"), "CREATE_ANSWER исполнен после сбоя ACQUIRE_MIC");
	assert.equal(runtime.getState().name, "CONNECTING");
	assert.deepEqual(micEvents, [{ role: "callee", micError: "denied" }]);
	assert.equal(published.length, 0);
});

// --- media-controller: SDP без трека всё равно несёт audio ---

class FakeTransceiver {
	constructor(kind, direction, track = null) {
		this.receiver = { track: { kind } };
		this.sender = { track };
		this.direction = direction;
	}
}

class FakePc {
	constructor() {
		this.transceivers = [];
		this.signalingState = "stable";
		FakePc.last = this;
	}
	getTransceivers() {
		return this.transceivers;
	}
	addTransceiver(kind, init) {
		const t = new FakeTransceiver(kind, init.direction);
		this.transceivers.push(t);
		return t;
	}
	addTrack() {}
	async createOffer() {
		return { type: "offer", sdp: this.transceivers.map((t) => `m=${t.receiver.track.kind} a=${t.direction}`).join("\n") };
	}
	async createAnswer() {
		return { type: "answer", sdp: this.transceivers.map((t) => `m=${t.receiver.track.kind} a=${t.direction}`).join("\n") };
	}
	async setLocalDescription(d) {
		this.localDescription = d;
	}
	async setRemoteDescription(d) {
		this.remoteDescription = d;
		// как в браузере: чужой offer с audio создаёт трансивер без нашего трека
		if (d.type === "offer") this.transceivers.push(new FakeTransceiver("audio", "sendrecv"));
	}
	close() {}
}

function controllerWithoutMic(name = "NotFoundError") {
	const events = [];
	const controller = createMediaController({
		RTCPeerConnectionImpl: FakePc,
		getUserMediaImpl: async () => {
			throw domError(name);
		},
		iceServers: [],
		onEvent: (e) => events.push(e),
	});
	return { controller, events };
}

test("media-controller: отказ getUserMedia -> ошибка MIC_UNAVAILABLE с причиной", async () => {
	const { controller } = controllerWithoutMic("NotAllowedError");
	await assert.rejects(controller.execute({ type: "ACQUIRE_MIC" }), (e) => e.code === "MIC_UNAVAILABLE" && e.micError === "denied");
});

test("media-controller: offer без трека содержит audio m-line recvonly", async () => {
	const { controller, events } = controllerWithoutMic();
	await controller.execute({ type: "CREATE_OFFER" });
	const offer = events.find((e) => e.type === "LOCAL_OFFER_READY");
	assert.match(offer.sdp.sdp, /m=audio a=recvonly/);
});

test("media-controller: ответ без микрофона содержит audio m-line recvonly", async () => {
	const { controller, events } = controllerWithoutMic();
	await controller.execute({ type: "SET_REMOTE", sdp: { type: "offer", sdp: "m=audio" } });
	await assert.rejects(controller.execute({ type: "ACQUIRE_MIC" }));
	await controller.execute({ type: "CREATE_ANSWER" });
	const answer = events.find((e) => e.type === "LOCAL_ANSWER_READY");
	assert.ok(answer, "ответ создан");
	assert.equal(FakePc.last.transceivers.length, 1, "в ответ не добавлено лишних m-line");
	assert.match(answer.sdp.sdp, /m=audio a=recvonly/);
});

// UI без DOM не рендерим — проверяем проводку по исходнику.
test("UI: предупреждение о микрофоне доходит до тоста, причина mic_unavailable подписана", async () => {
	const { readFileSync } = await import("node:fs");
	const root = new URL("../", import.meta.url);
	const callJs = readFileSync(new URL("src/ui/signals/call.js", root), "utf8");
	assert.match(callJs, /onMicUnavailable: \(\{ role, micError \}\) => notifyMicUnavailable\(role, micError\)/);
	assert.match(callJs, /pushToast\(micUnavailableMessage\(role, micError\)\)/);
	assert.match(callJs, /call\.mic\.listenOnly/);
	const overlay = readFileSync(new URL("src/ui/components/call-overlay.jsx", root), "utf8");
	assert.match(overlay, /mic_unavailable: "call\.reason\.micUnavailable"/);
});
