// Индикатор громкости в плашке звонка — ОДИН общий: показывает того, кто говорит сейчас (выбор
// пользователя 2026-10-21). Живой прогон 0.0.27 (Android): индикатор не реагировал на голос
// звонящего. Причины в старом Waveform (call-overlay.jsx): он брал только поток собеседника, если
// тот есть (remote || local — свой голос не виден никогда), а свой AudioContext создавал в эффекте,
// не по жесту, и не будил его (resume) — в suspended-контексте анализатор отдаёт тишину.
//
// Здесь: один AudioContext на звонок, resume() при создании и при первом pointerdown /
// возврате на вкладку, два анализатора (свой микрофон и собеседник), уровень — RMS по
// time-domain (domain/rooms/level-meter.js, тот же, что в Rooms) со сглаживанием, источник —
// более громкий из двух с удержанием holdMs, чтобы индикатор не дёргался между ними.
// Чистая логика + DI AudioContext/document — тестируется фейками (tests/call-level-meter.test.js).
import { computeRms, createLevelTracker } from "../rooms/level-meter.js";

export const LEVEL_FFT_SIZE = 256;
export const SOURCE_HOLD_MS = 400;
// Насколько «другой» должен быть громче показываемого, чтобы переключиться (доля RMS).
export const SWITCH_MARGIN = 0.01;

// Выбор показываемого источника: громче — с запасом margin; после переключения — не раньше holdMs.
export function createSpeakerPicker({ holdMs = SOURCE_HOLD_MS, margin = SWITCH_MARGIN } = {}) {
	let current = null;
	let switchedAt = -Infinity;
	return function pick(levels, now) {
		const local = levels.local ?? null;
		const remote = levels.remote ?? null;
		if (local === null && remote === null) {
			current = null;
			return { source: null, level: 0 };
		}
		if (current !== null && levels[current] == null) current = null; // источник пропал
		const louder = remote === null ? "local" : local === null ? "remote" : remote >= local ? "remote" : "local";
		if (current === null) {
			current = louder;
			switchedAt = now;
		} else if (louder !== current && levels[louder] > levels[current] + margin && now - switchedAt >= holdMs) {
			current = louder;
			switchedAt = now;
		}
		return { source: current, level: levels[current] };
	};
}

function hasAudio(stream) {
	return !!stream && (typeof stream.getAudioTracks !== "function" || stream.getAudioTracks().length > 0);
}

export function createCallLevelMeter({ AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext, doc = globalThis.document, holdMs = SOURCE_HOLD_MS, margin = SWITCH_MARGIN } = {}) {
	if (!AudioContextImpl) return null;
	const ctx = new AudioContextImpl();
	const pick = createSpeakerPicker({ holdMs, margin });
	const taps = { local: null, remote: null }; // { stream, source, analyser, tracker, buffer }
	let closed = false;

	function resume() {
		if (closed) return Promise.resolve();
		if (typeof ctx.resume === "function" && ctx.state === "suspended") return Promise.resolve(ctx.resume()).catch(() => {});
		return Promise.resolve();
	}
	const onPointer = () => resume();
	const onVisibility = () => {
		if (!doc || doc.visibilityState !== "hidden") resume();
	};
	doc?.addEventListener?.("pointerdown", onPointer, { passive: true });
	doc?.addEventListener?.("visibilitychange", onVisibility);
	resume();

	function unbind(kind) {
		const tap = taps[kind];
		if (!tap) return;
		try {
			tap.source.disconnect();
		} catch {
			// узел уже отключён
		}
		taps[kind] = null;
	}

	function bind(kind, stream) {
		if (taps[kind]?.stream === stream) return;
		unbind(kind);
		if (!hasAudio(stream)) return;
		let source;
		try {
			source = ctx.createMediaStreamSource(stream);
		} catch {
			return; // поток без звука/уже остановлен — индикатор просто молчит
		}
		const analyser = ctx.createAnalyser();
		analyser.fftSize = LEVEL_FFT_SIZE;
		source.connect(analyser); // только анализ: в destination не подключаем — себя не слышно
		taps[kind] = { stream, source, analyser, tracker: createLevelTracker(), buffer: new Uint8Array(analyser.fftSize) };
	}

	function setStreams({ local = null, remote = null } = {}) {
		if (closed) return;
		bind("local", local);
		bind("remote", remote);
	}

	function sample(now = Date.now()) {
		const levels = {};
		for (const kind of ["local", "remote"]) {
			const tap = taps[kind];
			if (!tap) continue;
			tap.analyser.getByteTimeDomainData(tap.buffer);
			levels[kind] = tap.tracker.update(computeRms(tap.buffer)).level;
		}
		return pick(levels, now);
	}

	function close() {
		if (closed) return;
		unbind("local");
		unbind("remote");
		closed = true;
		doc?.removeEventListener?.("pointerdown", onPointer);
		doc?.removeEventListener?.("visibilitychange", onVisibility);
		Promise.resolve(ctx.close?.()).catch(() => {});
	}

	return { setStreams, sample, resume, close, get state() {
		return ctx.state;
	} };
}

// Уровень RMS (речь ~0.02–0.3) -> доля высоты индикатора 0..1.
export function levelToHeight(level) {
	if (!Number.isFinite(level) || level <= 0) return 0;
	return Math.min(1, Math.sqrt(level * 4));
}
