// Индикатор громкости звонка (живой прогон 0.0.27, Android: не реагировал на голос звонящего).
// Фейковые AudioContext/MediaStream/document — тот же приём, что tests/audio-graph.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createCallLevelMeter, createSpeakerPicker, levelToHeight } from "../src/domain/calls/call-level-meter.js";
import { localMediaStream, remoteMediaStream, resetCallStreamsOnEnd } from "../src/ui/signals/call.js";

// Амплитуда сигнала в потоке: 0 — тишина. Анализатор читает её у потока, к которому подключён его источник.
function fakeStream(id, amplitude = 0, { audio = true } = {}) {
	return { id, amplitude, getAudioTracks: () => (audio ? [{ kind: "audio" }] : []) };
}

function makeFakeAudio({ initialState = "suspended" } = {}) {
	const created = [];
	class FakeAudioContext {
		constructor() {
			this.state = initialState;
			this.resumeCalls = 0;
			this.closeCalls = 0;
			this.sources = [];
			created.push(this);
		}
		resume() {
			this.resumeCalls += 1;
			this.state = "running";
			return Promise.resolve();
		}
		close() {
			this.closeCalls += 1;
			this.state = "closed";
			return Promise.resolve();
		}
		createMediaStreamSource(stream) {
			const ctx = this;
			const source = {
				stream,
				connected: [],
				disconnected: false,
				connect(node) {
					node.stream = stream;
					source.connected.push(node);
					return node;
				},
				disconnect() {
					source.disconnected = true;
				},
			};
			ctx.sources.push(source);
			return source;
		}
		createAnalyser() {
			const ctx = this;
			return {
				fftSize: 2048,
				stream: null,
				getByteTimeDomainData(arr) {
					// suspended-контекст граф не обрабатывает: тишина (128)
					const amp = ctx.state === "running" ? this.stream?.amplitude ?? 0 : 0;
					for (let i = 0; i < arr.length; i++) arr[i] = i % 2 === 0 ? 128 + amp : 128 - amp;
				},
			};
		}
	}
	return { FakeAudioContext, created };
}

function fakeDoc() {
	const listeners = new Map();
	return {
		visibilityState: "visible",
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type).add(fn);
		},
		removeEventListener(type, fn) {
			listeners.get(type)?.delete(fn);
		},
		fire(type) {
			for (const fn of [...(listeners.get(type) ?? [])]) fn();
		},
		count(type) {
			return listeners.get(type)?.size ?? 0;
		},
	};
}

// Несколько кадров подряд — сглаживание уровня (EMA) успевает дойти до значения.
function sampleFrames(meter, fromMs, frames, stepMs = 16) {
	let r;
	for (let i = 0; i < frames; i++) r = meter.sample(fromMs + i * stepMs);
	return r;
}

test("общий индикатор показывает того, кто говорит: свой голос виден, когда собеседник молчит", async () => {
	const { FakeAudioContext } = makeFakeAudio({ initialState: "running" });
	const meter = createCallLevelMeter({ AudioContextImpl: FakeAudioContext, doc: fakeDoc() });
	const me = fakeStream("me", 40);
	const peer = fakeStream("peer", 0);
	meter.setStreams({ local: me, remote: peer });
	const r = sampleFrames(meter, 0, 20);
	assert.equal(r.source, "local", "раньше брался только поток собеседника — свой голос не был виден никогда");
	assert.ok(r.level > 0.1);
	meter.close();
});

test("выбирает более громкий источник и переключается с удержанием (без дрожания)", () => {
	const pick = createSpeakerPicker({ holdMs: 400, margin: 0.01 });
	assert.equal(pick({ local: 0.3, remote: 0.05 }, 0).source, "local");
	// собеседник стал громче, но удержание ещё не прошло
	assert.equal(pick({ local: 0.05, remote: 0.3 }, 100).source, "local");
	assert.equal(pick({ local: 0.05, remote: 0.3 }, 399).source, "local");
	const switched = pick({ local: 0.05, remote: 0.3 }, 400);
	assert.equal(switched.source, "remote");
	assert.equal(switched.level, 0.3);
	// почти равные уровни (в пределах margin) — без переключения туда-обратно
	assert.equal(pick({ local: 0.305, remote: 0.3 }, 1000).source, "remote");
	// источник пропал (поток собеседника обнулился) — сразу оставшийся
	assert.equal(pick({ local: 0.2 }, 1010).source, "local");
	assert.deepEqual(pick({}, 1020), { source: null, level: 0 });
});

test("resume(): при создании, на первый pointerdown и на возврат на вкладку; в suspended — тишина", async () => {
	const { FakeAudioContext, created } = makeFakeAudio({ initialState: "suspended" });
	const doc = fakeDoc();
	// Браузер не даёт разбудить без жеста: первый resume() не помогает.
	const RefusingContext = class extends FakeAudioContext {
		resume() {
			this.resumeCalls += 1;
			if (this.resumeCalls > 1) this.state = "running";
			return Promise.resolve();
		}
	};
	const meter = createCallLevelMeter({ AudioContextImpl: RefusingContext, doc });
	const ctx = created[0];
	assert.equal(ctx.resumeCalls, 1, "будим сразу при создании");
	meter.setStreams({ local: fakeStream("me", 40), remote: null });
	assert.ok(sampleFrames(meter, 0, 10).level < 1e-9, "suspended — анализатор отдаёт тишину");
	doc.fire("pointerdown");
	assert.equal(ctx.resumeCalls, 2, "первый жест будит контекст");
	await Promise.resolve();
	assert.equal(ctx.state, "running");
	assert.ok(sampleFrames(meter, 1000, 20).level > 0.1, "после resume голос виден");
	doc.fire("pointerdown");
	assert.equal(ctx.resumeCalls, 2, "уже running — лишних resume нет");
	ctx.state = "suspended"; // ОС приостановила звук, пока вкладка была в фоне
	doc.fire("visibilitychange");
	assert.equal(ctx.resumeCalls, 3);
	meter.close();
});

test("смена потока (ICE-рестарт, новый трек) — перепривязка: старый источник отключён, контекст тот же", () => {
	const { FakeAudioContext, created } = makeFakeAudio({ initialState: "running" });
	const meter = createCallLevelMeter({ AudioContextImpl: FakeAudioContext, doc: fakeDoc() });
	const peer1 = fakeStream("peer1", 0);
	const me = fakeStream("me", 0);
	meter.setStreams({ local: me, remote: peer1 });
	meter.setStreams({ local: me, remote: peer1 }); // те же потоки — ничего не пересоздаём
	assert.equal(created[0].sources.length, 2);
	const peer2 = fakeStream("peer2", 50);
	meter.setStreams({ local: me, remote: peer2 });
	assert.equal(created.length, 1, "один AudioContext на звонок");
	const old = created[0].sources.find((s) => s.stream === peer1);
	assert.equal(old.disconnected, true);
	assert.equal(created[0].sources.length, 3);
	assert.equal(sampleFrames(meter, 0, 20).source, "remote");
	// поток без звуковой дорожки — не привязываем (createMediaStreamSource бы бросил)
	meter.setStreams({ local: fakeStream("video-only", 0, { audio: false }), remote: peer2 });
	assert.equal(created[0].sources.find((s) => s.stream === me).disconnected, true);
	assert.equal(created[0].sources.length, 3);
	meter.close();
});

test("close(): источники отключены, слушатели сняты, контекст закрыт; повторный close — без эффекта", () => {
	const { FakeAudioContext, created } = makeFakeAudio({ initialState: "running" });
	const doc = fakeDoc();
	const meter = createCallLevelMeter({ AudioContextImpl: FakeAudioContext, doc });
	meter.setStreams({ local: fakeStream("me", 10), remote: fakeStream("peer", 10) });
	assert.equal(doc.count("pointerdown"), 1);
	assert.equal(doc.count("visibilitychange"), 1);
	meter.close();
	meter.close();
	assert.equal(created[0].closeCalls, 1);
	assert.ok(created[0].sources.every((s) => s.disconnected));
	assert.equal(doc.count("pointerdown"), 0);
	assert.equal(doc.count("visibilitychange"), 0);
	meter.setStreams({ local: fakeStream("late", 10) });
	assert.equal(created[0].sources.length, 2, "после закрытия новые узлы не создаются");
});

test("нет Web Audio — индикатора нет, без исключений", () => {
	assert.equal(createCallLevelMeter({ AudioContextImpl: undefined, doc: fakeDoc() }), null);
});

test("levelToHeight: тишина — 0, громко — не выше 1", () => {
	assert.equal(levelToHeight(0), 0);
	assert.equal(levelToHeight(NaN), 0);
	assert.ok(levelToHeight(0.05) > 0.3);
	assert.equal(levelToHeight(5), 1);
});

test("потоки звонка обнуляются в IDLE и ENDED, но не посреди звонка", () => {
	localMediaStream.value = fakeStream("me");
	remoteMediaStream.value = fakeStream("peer");
	resetCallStreamsOnEnd("CONNECTED");
	resetCallStreamsOnEnd("RECONNECTING");
	assert.ok(localMediaStream.value && remoteMediaStream.value);
	resetCallStreamsOnEnd("ENDED");
	assert.equal(localMediaStream.value, null);
	assert.equal(remoteMediaStream.value, null);
	localMediaStream.value = fakeStream("me2");
	resetCallStreamsOnEnd("IDLE");
	assert.equal(localMediaStream.value, null);
	const src = readFileSync(new URL("../src/ui/signals/call.js", import.meta.url), "utf8");
	assert.match(src, /callState\.value = snapshot;\s*resetCallStreamsOnEnd\(stateName\);/, "вызывается на каждой смене состояния");
});

test("плашка звонка отдаёт индикатору оба потока, а не remote || local", () => {
	const src = readFileSync(new URL("../src/ui/components/call-overlay.jsx", import.meta.url), "utf8");
	assert.match(src, /<Waveform local=\{localMediaStream\.value\} remote=\{remoteMediaStream\.value\} \/>/);
	assert.doesNotMatch(src, /remoteMediaStream\.value \|\| localMediaStream\.value/);
	assert.doesNotMatch(src, /getByteFrequencyData/);
});
