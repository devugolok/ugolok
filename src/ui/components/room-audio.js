import { useEffect, useRef, useState } from "preact/hooks";
import { createAudioGraph } from "../../domain/rooms/adapters/audio-graph.js";
import { record as defaultTraceRecord, isTraceEnabled } from "../../core/diag/call-trace.js";

// Макет А2 (2026-10-11) — звук комнаты без визуализатора. Заменил
// room-audio-visualizer.jsx (Rooms, этап 5): спектрограмма, зашитые цвета и
// строка имён ушли, осталось то, без чего не слышно и не видно, кто говорит:
//   - audio-graph.js: свой поток + чужие, уровни по участникам;
//   - раздача чужих потоков по пулу <audio> (разблокирован жестом в quick.jsx)
//     и «Включить звук», если браузер заблокировал воспроизведение;
//   - один requestAnimationFrame на комнату (ROOMS-ALGO §7.4): уровень каждого
//     пишется в CSS-переменную --level (0…1) и класс is-speaking (свой
//     гистерезис, см. SPEAKING_ON) прямо на
//     карточку человека ([data-pubkey] внутри rootRef) и на столбики кнопки
//     «Микрофон» ([data-mic-level]) — БЕЗ перерисовки Preact на каждый кадр.
// Громкость (volume) с экрана убрана (открытый вопрос 1 задания), управление
// оставлено: по умолчанию 1.

// Обычная речь после шумоподавления браузера — RMS около 0.02…0.15, а флаг
// speaking доменного трекера (level-meter.js, порог 0.15) рассчитан на
// громкий сигнал и почти не загорается. Для кольца «говорит» — свой
// гистерезис по тому же сглаженному уровню (подобран на живой проверке).
const LEVEL_FULL_SCALE = 0.2;
const SPEAKING_ON = 0.05;
const SPEAKING_OFF = 0.03;

function cssLevel(level) {
	return Math.min(1, level / LEVEL_FULL_SCALE).toFixed(2);
}

export function useRoomAudio({ localStream, remoteStreams, selfPubkey, audioPoolRef, audioContext, rootRef, volume = 1 }) {
	const audioGraphRef = useRef(null);
	const [audioBlocked, setAudioBlocked] = useState(false);
	const slotByPeerRef = useRef(new Map());
	const prevRemotePeersRef = useRef(new Set());
	const prevRemoteStreamsRef = useRef(new Map());
	const trace = isTraceEnabled() ? defaultTraceRecord : null;

	// Граф живёт, пока есть свой поток (голос включён).
	useEffect(() => {
		if (!localStream) return;
		const graph = createAudioGraph(audioContext ? { context: audioContext } : {});
		// Звук чужих голосов идёт через пул <audio>, граф — только для уровней.
		graph.setMasterGain(0);
		void graph.resume();
		graph.addStream(selfPubkey, localStream, { isSelf: true });
		audioGraphRef.current = graph;
		return () => {
			graph.close();
			audioGraphRef.current = null;
			prevRemotePeersRef.current = new Set();
			prevRemoteStreamsRef.current = new Map();
		};
		// selfPubkey стабилен на сессию (эфемерная identity, ROOMS-SPEC §0).
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [localStream]);

	useEffect(() => {
		const graph = audioGraphRef.current;
		if (!graph) return;
		const currentPeers = new Set(remoteStreams.keys());
		const prev = prevRemotePeersRef.current;
		for (const peer of currentPeers) {
			const stream = remoteStreams.get(peer);
			if (!prev.has(peer) || prevRemoteStreamsRef.current.get(peer) !== stream) {
				graph.addStream(peer, stream, { isSelf: false });
			}
		}
		for (const peer of prev) {
			if (!currentPeers.has(peer)) graph.removeStream(peer);
		}
		prevRemotePeersRef.current = currentPeers;
		prevRemoteStreamsRef.current = new Map(remoteStreams);
	}, [remoteStreams, localStream]);

	// Чужие потоки — по слотам пула <audio>.
	useEffect(() => {
		const audioPool = audioPoolRef?.current;
		if (!audioPool || audioPool.length === 0) return;
		const slotByPeer = slotByPeerRef.current;
		const occupied = new Set(slotByPeer.values());
		for (const [peer, stream] of remoteStreams.entries()) {
			let idx = slotByPeer.get(peer);
			if (idx === undefined || idx >= audioPool.length) {
				idx = -1;
				for (let i = 0; i < audioPool.length; i++) {
					if (!occupied.has(i)) {
						idx = i;
						break;
					}
				}
				if (idx < 0) continue;
				slotByPeer.set(peer, idx);
				occupied.add(idx);
			}
			const el = audioPool[idx];
			if (!el) continue;
			if (el.srcObject !== stream) {
				el.removeAttribute("src");
				el.srcObject = stream;
				el.play().then(
					() => trace?.("play-attempt", { peer, ok: true }),
					(err) => {
						trace?.("play-rejected", { peer, name: err?.name ?? "Error" });
						setAudioBlocked(true);
					},
				);
			}
		}
		for (const [peer, idx] of [...slotByPeer.entries()]) {
			if (remoteStreams.has(peer)) continue;
			const el = audioPool[idx];
			if (el) {
				el.srcObject = null;
				el.removeAttribute("src");
			}
			slotByPeer.delete(peer);
		}
	}, [remoteStreams, audioPoolRef, trace]);

	useEffect(() => {
		const audioPool = audioPoolRef?.current;
		if (!audioPool) return;
		for (const el of audioPool) el.volume = volume;
	}, [volume, audioPoolRef, remoteStreams]);

	// Уровни: один rAF на комнату, запись прямо в DOM.
	useEffect(() => {
		if (!localStream) return;
		let raf;
		const touched = new Set();
		const speakingByPeer = new Map();
		function tick() {
			const graph = audioGraphRef.current;
			const root = rootRef?.current;
			if (graph && root) {
				const levels = graph.getLevels();
				for (const [pubkey, { level }] of levels) {
					const was = speakingByPeer.get(pubkey) ?? false;
					const speaking = was ? level > SPEAKING_OFF : level >= SPEAKING_ON;
					speakingByPeer.set(pubkey, speaking);
					const value = cssLevel(level);
					for (const el of root.querySelectorAll(`[data-pubkey="${pubkey}"]`)) {
						el.style.setProperty("--level", value);
						el.classList.toggle("is-speaking", speaking);
						touched.add(el);
					}
					if (pubkey === selfPubkey) {
						for (const el of root.querySelectorAll("[data-mic-level]")) {
							el.style.setProperty("--level", value);
							touched.add(el);
						}
					}
				}
			}
			raf = requestAnimationFrame(tick);
		}
		raf = requestAnimationFrame(tick);
		return () => {
			cancelAnimationFrame(raf);
			for (const el of touched) {
				el.style.removeProperty("--level");
				el.classList.remove("is-speaking");
			}
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [localStream]);

	// Голос выключили — блокировки звука больше нет.
	useEffect(() => {
		if (!localStream) setAudioBlocked(false);
	}, [localStream]);

	function enableSound() {
		const audioPool = audioPoolRef?.current;
		if (!audioPool) return;
		Promise.all(audioPool.map((el) => el.play().catch((err) => err))).then((results) => {
			const blocked = results.some((r) => r instanceof Error);
			setAudioBlocked(blocked);
			for (const [peer] of remoteStreams.entries()) {
				if (blocked) trace?.("play-rejected", { peer, name: "NotAllowedError" });
				else trace?.("play-attempt", { peer, ok: true });
			}
		});
	}

	return { audioBlocked, enableSound };
}
