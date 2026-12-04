import { test } from "node:test";
import assert from "node:assert/strict";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createCallRuntime } from "../src/domain/calls/call-runtime.js";
import { buildCallSignalEvent } from "../src/domain/calls/signaling-adapter.js";

// Этап 48, п.5 — call-runtime.js склеивает call-fsm.js (реальный, не подменяется —
// это и есть предмет проверки) с media-controller.js (ЗАСТАБЛЕН — реальный WebRTC
// недоступен в node:test) и signaling-adapter.js (РЕАЛЬНЫЙ — round-trip шифрования
// реальными ключами даёт более сильную гарантию, чем мок; только `publish` застаблен).
//
// НАЙДЕНО ЖИВЫМ E2E (после первой версии этого файла) — dispatch() внутри
// call-runtime.js стал async и исполняет команды ОДНОГО перехода строго
// последовательно (было — "запустить и забыть", из-за чего ACQUIRE_MIC и
// CREATE_OFFER гонялись между собой, и настоящий WebRTC иногда создавал offer
// БЕЗ ещё не добавленного трека микрофона — ICE не собирался вовсе). Тесты
// поэтому await'ят flush() после каждого действия, запускающего dispatch —
// синхронная проверка сразу после вызова больше не отражает состояние ПОСЛЕ
// полной обработки перехода.
function flush() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

const ALICE_PRIV = new Uint8Array(32).fill(21);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const BOB_PRIV = new Uint8Array(32).fill(42);
const BOB_PUB = bytesToHex(getPublicKey(BOB_PRIV));

function fakeMediaController() {
	const calls = [];
	let onEventRef;
	const factory = (opts) => {
		onEventRef = opts.onEvent;
		return {
			execute: async (command) => {
				calls.push(command);
			},
		};
	};
	return { factory, calls, fire: async (event) => { onEventRef(event); await flush(); } };
}

function fakeTimers() {
	let idCounter = 0;
	const scheduled = new Map(); // id -> fn, в порядке вставки
	return {
		setTimeoutImpl: (fn) => {
			const id = ++idCounter;
			scheduled.set(id, fn);
			return id;
		},
		clearTimeoutImpl: (id) => scheduled.delete(id),
		get pendingCount() {
			return scheduled.size;
		},
		async fireOldest() {
			const [id, fn] = [...scheduled.entries()][0];
			scheduled.delete(id);
			fn();
			await flush();
		},
	};
}

function makeRuntime(myPriv, myPub, extra = {}) {
	const media = fakeMediaController();
	const timers = fakeTimers();
	const published = [];
	const stateChanges = [];
	const runtime = createCallRuntime({
		myPubkey: myPub,
		privKey: myPriv,
		publish: async (event) => {
			published.push(event);
			return { ok: true };
		},
		onStateChange: (stateName, reason) => stateChanges.push({ stateName, reason }),
		createMediaController: media.factory,
		setTimeoutImpl: timers.setTimeoutImpl,
		clearTimeoutImpl: timers.clearTimeoutImpl,
		...extra,
	});
	return { runtime, media, timers, published, stateChanges };
}

function incomingEventFrom(senderPriv, recipientPub, payload) {
	return buildCallSignalEvent(senderPriv, recipientPub, payload);
}

test("placeCall: USER_PLACE_CALL -> OUTGOING_RINGING, ACQUIRE_MIC+CREATE_OFFER на mediaController (СТРОГО последовательно), ring-таймер запущен, EMIT дошёл до onStateChange", async () => {
	const { runtime, media, timers, stateChanges } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();

	assert.equal(runtime.getState().name, "OUTGOING_RINGING");
	assert.equal(runtime.getState().role, "caller");
	assert.deepEqual(
		media.calls.map((c) => c.type),
		["ACQUIRE_MIC", "CREATE_OFFER"],
	);
	assert.equal(timers.pendingCount, 1, "ring-таймер должен быть запущен");
	assert.deepEqual(stateChanges, [{ stateName: "OUTGOING_RINGING", reason: undefined }]);
});

test("mediaController эмитит LOCAL_OFFER_READY -> SEND_OFFER реально публикуется через signaling-adapter (kind 20075, NIP-44)", async () => {
	const { runtime, media, published } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "real-sdp" } });

	assert.equal(published.length, 1);
	assert.equal(published[0].kind, 20075);
	assert.equal(published[0].pubkey, ALICE_PUB);
});

test("ring timeout: таймер срабатывает -> ENDED(no_answer) остаётся, пока человек не закроет", async () => {
	const { runtime, media, timers, stateChanges } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	await timers.fireOldest(); // ring

	assert.equal(runtime.getState().name, "ENDED");
	assert.equal(runtime.getState().reason, "no_answer");
	assert.ok(media.calls.some((c) => c.type === "CLOSE_PC"));
	// «не ответили» не прячется само через 3 с (NAY-129).
	assert.equal(timers.pendingCount, 0, "автовозврат в IDLE для no_answer не планируется");
	assert.deepEqual(stateChanges.at(-1), { stateName: "ENDED", reason: "no_answer" });
});

test("ENDED(cancelled) автоматически возвращается в IDLE спустя паузу (VOICE.md §1.1) — иначе следующий звонок не проходил бы вовсе", async () => {
	const { runtime, media, timers, stateChanges } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	runtime.hangup();
	await flush();
	assert.equal(runtime.getState().name, "ENDED");
	assert.equal(runtime.getState().reason, "cancelled");

	await timers.fireOldest(); // ended-auto-reset
	assert.equal(runtime.getState().name, "IDLE");
	assert.deepEqual(stateChanges.at(-1), { stateName: "IDLE", reason: undefined });

	// Раз мы снова в IDLE — новый звонок обязан пройти как обычный happy path,
	// а не молча проигнорироваться (I5 — ENDED игнорирует ВСЁ, IDLE — нет).
	runtime.placeCall(BOB_PUB);
	await flush();
	assert.equal(runtime.getState().name, "OUTGOING_RINGING");
	assert.deepEqual(
		media.calls.slice(-2).map((c) => c.type),
		["ACQUIRE_MIC", "CREATE_OFFER"],
	);
});

test("dismissEnded(): ручной сброс ENDED(no_answer) -> IDLE, автотаймера нет", async () => {
	const { runtime, timers } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	await timers.fireOldest(); // ring -> ENDED
	assert.equal(runtime.getState().name, "ENDED");
	assert.equal(runtime.getState().reason, "no_answer");
	assert.equal(timers.pendingCount, 0);

	runtime.dismissEnded();
	assert.equal(runtime.getState().name, "IDLE");
	assert.equal(timers.pendingCount, 0);
});

test("SEND_OFFER: эфемерное протухание — следующая подпись со сдвигом часов, звонок не обрывается", async () => {
	const { resetRelayClock } = await import("../src/domain/transport/relay-clock.js");
	resetRelayClock();
	let calls = 0;
	const seen = [];
	try {
		const { runtime, media } = makeRuntime(ALICE_PRIV, ALICE_PUB, {
			publish: async (event) => {
				seen.push(event.created_at);
				calls += 1;
				if (calls === 1) return { ok: false, reason: "invalid: ephemeral event expired" };
				return { ok: true };
			},
		});
		runtime.placeCall(BOB_PUB);
		await flush();
		await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "x" } });
		await flush();
		assert.equal(runtime.getState().name, "OUTGOING_RINGING");
		assert.equal(calls, 2);
		assert.ok(seen[1] >= seen[0] + 120);
	} finally {
		resetRelayClock();
	}
});

test("SEND_OFFER: постоянный отказ острова сразу ENDED и отдаёт текст OK", async () => {
	const reasons = [];
	let calls = 0;
	const { runtime, media } = makeRuntime(ALICE_PRIV, ALICE_PUB, {
		publish: async () => {
			calls += 1;
			return { ok: false, reason: "blocked: pubkey" };
		},
		onSignalRejected: (reason) => reasons.push(reason),
	});
	runtime.placeCall(BOB_PUB);
	await flush();
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "x" } });
	await flush();
	// Вторая публикация — SEND_HANGUP при переходе в ENDED, не повтор оффера.
	assert.equal(calls, 2);
	assert.equal(runtime.getState().name, "ENDED");
	assert.equal(runtime.getState().reason, "signal_failed");
	assert.deepEqual(reasons, ["blocked: pubkey"]);
});

test("SEND_OFFER не доставлен за бюджет -> ENDED(signal_failed) без автосброса", async () => {
	const realNow = Date.now;
	let now = realNow();
	const { runtime, media } = makeRuntime(ALICE_PRIV, ALICE_PUB, {
		publish: async () => {
			now += 30_000;
			return { ok: false };
		},
	});
	runtime.placeCall(BOB_PUB);
	await flush();
	Date.now = () => now;
	try {
		await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "x" } });
		await flush();
		assert.equal(runtime.getState().name, "ENDED");
		assert.equal(runtime.getState().reason, "signal_failed");
	} finally {
		Date.now = realNow;
	}
});

test("dismissEnded() в состоянии, отличном от ENDED, — no-op", async () => {
	const { runtime } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	const before = runtime.getState();
	runtime.dismissEnded();
	assert.deepEqual(runtime.getState(), before);
});

test("полный happy path caller: placeCall -> LOCAL_OFFER_READY -> входящий REMOTE_ANSWER (реальное шифрование) -> CONNECTING -> ICE_CONNECTED -> CONNECTED", async () => {
	const { runtime, media, stateChanges } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	const sessionId = runtime.getState().sessionId;
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "offer-sdp" } });

	// Боб отвечает — реальное NIP-44-шифрование Bob -> Alice, тот же путь, что придёт с relay.
	const answerEvent = incomingEventFrom(BOB_PRIV, ALICE_PUB, { type: "answer", sessionId, sdp: { type: "answer", sdp: "answer-sdp" } });
	runtime.handleIncomingSignal(answerEvent);
	await flush();
	assert.equal(runtime.getState().name, "CONNECTING");

	await media.fire({ type: "ICE_CONNECTED" });
	assert.equal(runtime.getState().name, "CONNECTED");
	assert.equal(runtime.getState().restartCount, 0);
	assert.deepEqual(
		stateChanges.map((s) => s.stateName),
		["OUTGOING_RINGING", "CONNECTING", "CONNECTED"],
	);
});

test("полный happy path callee: входящий REMOTE_OFFER (реальное шифрование) -> INCOMING_RINGING -> accept -> CONNECTING -> LOCAL_ANSWER_READY публикует SEND_ANSWER -> ICE_CONNECTED -> CONNECTED", async () => {
	const { runtime, media, published } = makeRuntime(BOB_PRIV, BOB_PUB);
	const offerEvent = incomingEventFrom(ALICE_PRIV, BOB_PUB, { type: "offer", sessionId: "sess-1", sdp: { type: "offer", sdp: "alice-offer" } });

	runtime.handleIncomingSignal(offerEvent);
	await flush();
	assert.equal(runtime.getState().name, "INCOMING_RINGING");
	assert.equal(runtime.getState().peerPubkey, ALICE_PUB);

	runtime.accept();
	await flush();
	assert.equal(runtime.getState().name, "CONNECTING");
	assert.ok(media.calls.some((c) => c.type === "CREATE_ANSWER"));

	await media.fire({ type: "LOCAL_ANSWER_READY", sdp: { type: "answer", sdp: "bob-answer" } });
	assert.equal(published.length, 1);
	assert.equal(published[0].pubkey, BOB_PUB);

	await media.fire({ type: "ICE_CONNECTED" });
	assert.equal(runtime.getState().name, "CONNECTED");
});

test("reject: USER_REJECT -> ENDED(rejected), SEND_HANGUP публикуется", async () => {
	const { runtime, published } = makeRuntime(BOB_PRIV, BOB_PUB);
	const offerEvent = incomingEventFrom(ALICE_PRIV, BOB_PUB, { type: "offer", sessionId: "sess-2", sdp: { type: "offer", sdp: "x" } });
	runtime.handleIncomingSignal(offerEvent);
	await flush();
	runtime.reject();
	await flush();

	assert.equal(runtime.getState().name, "ENDED");
	assert.equal(runtime.getState().reason, "rejected");
	assert.equal(published.length, 1);
});

test("hangup во время CONNECTED: ENDED(hangup), CLOSE_PC исполнен", async () => {
	const { runtime, media } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	const sessionId = runtime.getState().sessionId;
	const answerEvent = incomingEventFrom(BOB_PRIV, ALICE_PUB, { type: "answer", sessionId, sdp: { type: "answer", sdp: "a" } });
	runtime.handleIncomingSignal(answerEvent);
	await flush();
	await media.fire({ type: "ICE_CONNECTED" });
	assert.equal(runtime.getState().name, "CONNECTED");

	runtime.hangup();
	await flush();
	assert.equal(runtime.getState().name, "ENDED");
	assert.equal(runtime.getState().reason, "hangup");
	assert.ok(media.calls.some((c) => c.type === "CLOSE_PC"));
});

test("ICE restart (impolite): ICE_DISCONNECTED -> restartTick-таймер -> RESTART_TICK -> DO_ICE_RESTART -> ICE_CONNECTED -> CONNECTED, restartCount сброшен", async () => {
	// ALICE_PUB > BOB_PUB лексикографически (проверено фактическими secp256k1-ключами,
	// не предположением) -> ALICE impolite относительно BOB.
	const { runtime, media, timers } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	const offerEvent = incomingEventFrom(BOB_PRIV, ALICE_PUB, { type: "offer", sessionId: "sess-3", sdp: { type: "offer", sdp: "x" } });
	runtime.handleIncomingSignal(offerEvent);
	await flush();
	runtime.accept();
	await flush();
	await media.fire({ type: "LOCAL_ANSWER_READY", sdp: { type: "answer", sdp: "y" } });
	await media.fire({ type: "ICE_CONNECTED" });
	assert.equal(runtime.getState().name, "CONNECTED");
	assert.equal(runtime.getState().polite, false, "ALICE impolite относительно BOB");

	await media.fire({ type: "ICE_DISCONNECTED" });
	assert.equal(runtime.getState().name, "RECONNECTING");
	// TZ-recovery-policy.md §3 — heartbeat (взведён на ICE_CONNECTED выше) и
	// restartTick (взведён на ICE_DISCONNECTED) — теперь ОБА таймера тикают
	// параллельно, не один.
	assert.equal(timers.pendingCount, 2, "heartbeat + restartTick запущены одновременно");

	// heartbeat взведён РАНЬШЕ (при ICE_CONNECTED) — в моке fireOldest() по
	// порядку вставки, поэтому именно он "старше"; первый вызов его и
	// сработает (безобидно — SEND_HEARTBEAT + перевзвод), второй — restartTick.
	await timers.fireOldest(); // HEARTBEAT_TICK
	assert.equal(runtime.getState().name, "RECONNECTING", "heartbeat не влияет на восстановление");
	await timers.fireOldest(); // RESTART_TICK
	assert.equal(runtime.getState().name, "RECONNECTING");
	assert.equal(runtime.getState().restartCount, 1);
	assert.ok(
		media.calls.some((c) => c.type === "DO_ICE_RESTART" && c.recreate === false && c.forceRelay === false),
		"impolite сам инициирует рестарт, попытка №1 — без пересоздания pc и без форс-relay",
	);

	await media.fire({ type: "ICE_CONNECTED" });
	assert.equal(runtime.getState().name, "CONNECTED");
	assert.equal(runtime.getState().restartCount, 0);
});

test("handleIncomingSignal: событие, зашифрованное НЕ для нас (чужой получатель) — расшифровка проваливается, состояние не меняется", async () => {
	const { runtime } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	const MALLORY_PRIV = new Uint8Array(32).fill(7);
	const MALLORY_PUB = bytesToHex(getPublicKey(MALLORY_PRIV));
	const notForMe = incomingEventFrom(BOB_PRIV, MALLORY_PUB, { type: "offer", sessionId: "s", sdp: "x" });

	assert.doesNotThrow(() => runtime.handleIncomingSignal(notForMe));
	await flush();
	assert.equal(runtime.getState().name, "IDLE");
});

test("handleIncomingSignal: событие для чужой (устаревшей) сессии игнорируется (I1), текущий звонок не трогается", async () => {
	const { runtime } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	const before = runtime.getState();

	const staleHangup = incomingEventFrom(BOB_PRIV, ALICE_PUB, { type: "hangup", sessionId: "какая-то-другая-сессия" });
	runtime.handleIncomingSignal(staleHangup);
	await flush();

	assert.deepEqual(runtime.getState(), before);
});

// Живой баг "звонок-призрак" (найден live-тестом, 2026-10-04): offer,
// доставленный с опозданием (телефон проснулся/переподключился позже, чем
// звонящий сдался по RING_TIMEOUT), безусловно запускал INCOMING_RINGING в
// IDLE — на экране "звонит" контакт, который уже сам закрыл свою сессию.
test("handleIncomingSignal: REMOTE_OFFER старше RING_TIMEOUT (доставлен с опозданием, напр. после сна телефона) игнорируется — IDLE не превращается в звонок-призрак", async () => {
	const { runtime } = makeRuntime(BOB_PRIV, BOB_PUB);
	const staleCreatedAt = Math.floor(Date.now() / 1000) - 70; // старше RING_TIMEOUT=60с
	const staleOffer = buildCallSignalEvent(ALICE_PRIV, BOB_PUB, { type: "offer", sessionId: "ghost", sdp: { type: "offer", sdp: "x" } }, staleCreatedAt);

	runtime.handleIncomingSignal(staleOffer);
	await flush();

	assert.equal(runtime.getState().name, "IDLE", "протухший offer не должен поднимать INCOMING_RINGING");
});

test("handleIncomingSignal: REMOTE_OFFER моложе RING_TIMEOUT доставляется как обычно (порог не слишком агрессивен)", async () => {
	const { runtime } = makeRuntime(BOB_PRIV, BOB_PUB);
	const freshCreatedAt = Math.floor(Date.now() / 1000) - 45; // холодный старт ~36 с, моложе RING_TIMEOUT=60с
	const freshOffer = buildCallSignalEvent(ALICE_PRIV, BOB_PUB, { type: "offer", sessionId: "real", sdp: { type: "offer", sdp: "x" } }, freshCreatedAt);

	runtime.handleIncomingSignal(freshOffer);
	await flush();

	assert.equal(runtime.getState().name, "INCOMING_RINGING", "свежий offer в пределах RING_TIMEOUT обязан звонить как обычно");
});

// --- Rooms, этап 4 (ROOMS-SPEC §5.3) — hTopic пробрасывается в ctx сигналинга ---

test("createCallRuntime({hTopic}): опубликованные сигнальные события несут тег h (mesh-supervisor.js использует эту опцию)", async () => {
	const hTopic = "c".repeat(64);
	const { runtime, media, published } = makeRuntime(ALICE_PRIV, ALICE_PUB, { hTopic });
	runtime.placeCall(BOB_PUB);
	await flush();
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "sdp" } });

	assert.equal(published.length, 1);
	assert.deepEqual(published[0].tags, [["p", BOB_PUB], ["h", hTopic]]);
});

test("createCallRuntime без hTopic (обычный 1:1-звонок) — опубликованные события тега h не несут", async () => {
	const { runtime, media, published } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "sdp" } });

	assert.deepEqual(published[0].tags, [["p", BOB_PUB]]);
});

// TZ-diag-trace.md §6 — трассировка не должна долетать до звонка ни при каких
// условиях, даже если сам колбэк сломан (тест намеренно подсовывает бросающий
// onTrace, а не реальный call-trace.js).
test("onTrace, который бросает исключение, не долетает до логики звонка — FSM продолжает работать как обычно", async () => {
	const { runtime, media, published, stateChanges } = makeRuntime(ALICE_PRIV, ALICE_PUB, {
		onTrace: () => {
			throw new Error("трассировщик сломан");
		},
	});
	runtime.placeCall(BOB_PUB);
	await flush();
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "sdp" } });

	assert.equal(runtime.getState().name, "OUTGOING_RINGING");
	assert.equal(published.length, 1, "публикация всё равно случилась несмотря на бросающий onTrace");
	assert.ok(stateChanges.some((s) => s.stateName === "OUTGOING_RINGING"));
});

// TZ §0.1 — прямая проверка того, что задание запрещало чинить: сбой
// публикации по-прежнему теряется молча (никакого retry), но теперь ВИДЕН в
// трассировке как phase:"error" с errorMessage — этого раньше нельзя было
// различить снаружи никак, кроме console.warn.
test("onTrace видит phase:'error' на сигнальной команде, когда publish() бросает", async () => {
	const traced = [];
	const { runtime, media } = makeRuntime(ALICE_PRIV, ALICE_PUB, {
		publish: async () => {
			throw new Error('relay-pool: send() недоступен в состоянии "disconnected"');
		},
		onTrace: (ev, payload) => traced.push({ ev, payload }),
	});
	runtime.placeCall(BOB_PUB);
	await flush();
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "sdp" } });

	const commandTraces = traced.filter((t) => t.ev === "command" && t.payload.name === "SEND_OFFER");
	assert.equal(commandTraces.some((t) => t.payload.phase === "start"), true);
	const errorTrace = commandTraces.find((t) => t.payload.phase === "error");
	assert.ok(errorTrace, "ожидалась запись phase:'error'");
	assert.match(errorTrace.payload.errorMessage, /disconnected/);
	assert.equal(runtime.getState().name, "OUTGOING_RINGING");
});

test("SEND_OFFER: первые две публикации падают — третья доставляет, ребро не молчит", async () => {
	let calls = 0;
	const delayed = [];
	const media = fakeMediaController();
	const runtime = createCallRuntime({
		myPubkey: ALICE_PUB,
		privKey: ALICE_PRIV,
		publish: async (event) => {
			calls += 1;
			if (calls < 3) throw new Error("transient");
			return { ok: true, eventId: event.id };
		},
		createMediaController: media.factory,
		setTimeoutImpl: (fn, ms) => {
			if (ms === 400) {
				delayed.push(fn);
				return delayed.length;
			}
			return 0;
		},
		clearTimeoutImpl: () => {},
	});
	runtime.placeCall(BOB_PUB);
	await flush();
	const offerDone = media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "sdp" } });
	await flush();
	assert.equal(calls, 1);
	assert.equal(delayed.length, 1);
	delayed.shift()();
	await flush();
	assert.equal(calls, 2);
	delayed.shift()();
	await flush();
	await offerDone;
	assert.equal(calls, 3);
	assert.equal(runtime.getState().name, "OUTGOING_RINGING");
});

test("hangup: CLOSE_PC и EMIT не ждут SEND_HANGUP", async () => {
	let releaseHangup;
	const hangupGate = new Promise((r) => {
		releaseHangup = r;
	});
	let blockPublish = false;
	const media = fakeMediaController();
	const stateChanges = [];
	const runtime = createCallRuntime({
		myPubkey: ALICE_PUB,
		privKey: ALICE_PRIV,
		publish: async () => {
			if (blockPublish) await hangupGate;
			return { ok: true };
		},
		onStateChange: (stateName) => stateChanges.push(stateName),
		createMediaController: media.factory,
		setTimeoutImpl: () => 0,
		clearTimeoutImpl: () => {},
	});
	runtime.placeCall(BOB_PUB);
	await flush();
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "sdp" } });
	const answer = incomingEventFrom(BOB_PRIV, ALICE_PUB, { type: "answer", sessionId: runtime.getState().sessionId, sdp: { type: "answer", sdp: "a" } });
	runtime.handleIncomingSignal(answer);
	await flush();
	await media.fire({ type: "ICE_CONNECTED" });
	await flush();
	assert.equal(runtime.getState().name, "CONNECTED");
	media.calls.length = 0;
	blockPublish = true;
	runtime.hangup();
	await flush();
	assert.ok(media.calls.some((c) => c.type === "CLOSE_PC"), "CLOSE_PC не ждёт доставку хангапа");
	assert.ok(stateChanges.includes("ENDED"), "EMIT(ENDED) не ждёт доставку хангапа");
	releaseHangup();
});

test("dispatch сериализован: SET_REMOTE ещё не закончился, REMOTE_ICE ждёт своей очереди", async () => {
	const order = [];
	let releaseSetRemote;
	const runtime = createCallRuntime({
		myPubkey: BOB_PUB,
		privKey: BOB_PRIV,
		publish: async () => ({ ok: true }),
		createMediaController: () => ({
			execute: async (command) => {
				order.push(command.type);
				if (command.type === "SET_REMOTE") {
					await new Promise((resolve) => {
						releaseSetRemote = resolve;
					});
				}
			},
		}),
		setTimeoutImpl: () => 0,
		clearTimeoutImpl: () => {},
	});
	const offer = incomingEventFrom(ALICE_PRIV, BOB_PUB, { type: "offer", sessionId: "sid-1", sdp: { type: "offer", sdp: "o" } });
	runtime.handleIncomingSignal(offer);
	await flush();
	assert.deepEqual(order, ["SET_REMOTE"]);
	const ice = incomingEventFrom(ALICE_PRIV, BOB_PUB, { type: "ice", sessionId: "sid-1", candidate: "c1" });
	runtime.handleIncomingSignal(ice);
	await flush();
	assert.deepEqual(order, ["SET_REMOTE"], "ICE не должен стартовать, пока SET_REMOTE не закончился");
	releaseSetRemote();
	await flush();
	await flush();
	assert.deepEqual(order, ["SET_REMOTE", "ADD_ICE"]);
});

// NAY-75, живой прогон 12.11.2026 15:27 МСК: приложение убито, экран
// заблокирован. Два REMOTE_ICE пришли в IDLE раньше REMOTE_OFFER на ~6 мс,
// FSM их выкинул, после ответа iceState так и остался new.
test("ранние ICE до offer не теряются: после SET_REMOTE уходят в ADD_ICE в том же порядке", async () => {
	const { runtime, media } = makeRuntime(BOB_PRIV, BOB_PUB);
	const ice1 = incomingEventFrom(ALICE_PRIV, BOB_PUB, { type: "ice", sessionId: "cold-1", candidate: "cand-a" });
	const ice2 = incomingEventFrom(ALICE_PRIV, BOB_PUB, { type: "ice", sessionId: "cold-1", candidate: "cand-b" });
	runtime.handleIncomingSignal(ice1);
	runtime.handleIncomingSignal(ice2);
	await flush();
	assert.equal(runtime.getState().name, "IDLE");
	assert.equal(media.calls.length, 0, "до offer кандидат не должен попасть в чужой PeerConnection");

	const offer = incomingEventFrom(ALICE_PRIV, BOB_PUB, { type: "offer", sessionId: "cold-1", sdp: { type: "offer", sdp: "alice-offer" } });
	runtime.handleIncomingSignal(offer);
	await flush();
	assert.equal(runtime.getState().name, "INCOMING_RINGING");
	assert.deepEqual(
		media.calls.map((c) => c.type),
		["SET_REMOTE", "ADD_ICE", "ADD_ICE"],
	);
	assert.deepEqual(
		media.calls.filter((c) => c.type === "ADD_ICE").map((c) => c.candidate),
		["cand-a", "cand-b"],
	);
});

test("ранний ICE чужой сессии не применяется к offer другой сессии", async () => {
	const { runtime, media } = makeRuntime(BOB_PRIV, BOB_PUB);
	const ice = incomingEventFrom(ALICE_PRIV, BOB_PUB, { type: "ice", sessionId: "other-sess", candidate: "foreign" });
	const offer = incomingEventFrom(ALICE_PRIV, BOB_PUB, { type: "offer", sessionId: "this-sess", sdp: { type: "offer", sdp: "o" } });
	runtime.handleIncomingSignal(ice);
	runtime.handleIncomingSignal(offer);
	await flush();
	assert.equal(runtime.getState().sessionId, "this-sess");
	assert.equal(media.calls.filter((c) => c.type === "ADD_ICE").length, 0);
	assert.ok(media.calls.some((c) => c.type === "SET_REMOTE"));
});

test("тот же offer трижды в CONNECTED без restart -> CREATE_ANSWER не вызывается", async () => {
	const { runtime, media } = makeRuntime(ALICE_PRIV, ALICE_PUB);
	runtime.placeCall(BOB_PUB);
	await flush();
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "sdp" } });
	const answer = incomingEventFrom(BOB_PRIV, ALICE_PUB, { type: "answer", sessionId: runtime.getState().sessionId, sdp: { type: "answer", sdp: "a" } });
	runtime.handleIncomingSignal(answer);
	await flush();
	await media.fire({ type: "ICE_CONNECTED" });
	await flush();
	assert.equal(runtime.getState().name, "CONNECTED");
	media.calls.length = 0;
	const replay = incomingEventFrom(BOB_PRIV, ALICE_PUB, {
		type: "offer",
		sessionId: runtime.getState().sessionId,
		sdp: { type: "offer", sdp: "old" },
	});
	runtime.handleIncomingSignal(replay);
	await flush();
	runtime.handleIncomingSignal(replay);
	await flush();
	runtime.handleIncomingSignal(replay);
	await flush();
	assert.equal(runtime.getState().name, "CONNECTED");
	assert.equal(media.calls.filter((c) => c.type === "CREATE_ANSWER").length, 0);
	assert.equal(media.calls.filter((c) => c.type === "SET_REMOTE").length, 0);
});

// TZ §2.4, второй капкан — реальное подтверждение OK от релея (не просто
// "publish() не бросил") доходит до записи как relayOk/eventId.
test("onTrace видит relayOk/eventId на успешной сигнальной команде (реальное подтверждение relay, не 'не бросило')", async () => {
	const traced = [];
	const { runtime, media } = makeRuntime(ALICE_PRIV, ALICE_PUB, {
		publish: async (event) => ({ ok: true, eventId: event.id }),
		onTrace: (ev, payload) => traced.push({ ev, payload }),
	});
	runtime.placeCall(BOB_PUB);
	await flush();
	await media.fire({ type: "LOCAL_OFFER_READY", sdp: { type: "offer", sdp: "v=0\r\na=ice-ufrag:abc123\r\na=candidate:1 1 UDP 1 1.2.3.4 1 typ host\r\n" } });

	const ok = traced.find((t) => t.ev === "command" && t.payload.name === "SEND_OFFER" && t.payload.phase === "ok");
	assert.ok(ok);
	assert.equal(ok.payload.relayOk, true);
	assert.equal(typeof ok.payload.eventId, "string");
	assert.equal(ok.payload.iceUfrag, "abc123");
	assert.equal(ok.payload.candidateCount, 1);
});
