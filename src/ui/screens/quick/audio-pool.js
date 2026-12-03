// Пул тихих <audio>-элементов и AudioContext комнаты: «разблокировка» в жесте пользователя,
// чтобы голоса собеседников потом играли без нового нажатия. Вынесено из
// screens/quick/index.jsx (2026-10-22); состояние — в ref'ах компонента { poolRef, ctxRef }.

// 0.1 с тишины — play() на элементе без источника не резолвится (HTML),
// Safari снимает автоплей только после реального воспроизведения в жесте.
const SILENT_WAV = "data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAPP4AAEagAAACABAAZGF0YQgAAAAAAAAA";

export function destroyAudioPoolRefs({ poolRef: audioPoolRef, ctxRef: audioCtxRef }) {
	const pool = audioPoolRef.current;
	if (pool) {
		for (const el of pool) {
			el.srcObject = null;
			el.removeAttribute("src");
			el.remove();
		}
		audioPoolRef.current = null;
	}
	if (audioCtxRef.current) {
		try {
			audioCtxRef.current.close();
		} catch {
			// уже закрыт
		}
		audioCtxRef.current = null;
	}
}

// НАЙДЕНО ЖИВЬЁМ (владелец, Mac mini/Tauri-WKWebView, Э3, 2026-09-27) —
// разблокировка пула тихих <audio>-элементов (нужна для последующего
// автовоспроизведения удалённых голосов без нового жеста) на этой
// платформе заняла 11 СЕКУНД вместо мгновенно — el.play() у WKWebView,
// похоже, подвисает на автоплей-политике вместо быстрого resolve/reject.
// "Подключиться" выглядел полностью нерабочим все эти 11с (voiceBusy
// не имеет отдельного видимого индикатора). Таймаут — best-effort и так
// (все .play() уже .catch()'иваются), зависание ничем не лучше отказа.
export function withTimeout(promise, ms) {
	return Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);
}

export async function unlockAudioPool({ poolRef: audioPoolRef, ctxRef: audioCtxRef }, size) {
	const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
	if (AC && !audioCtxRef.current) {
		const ctx = new AC();
		audioCtxRef.current = ctx;
		try {
			await withTimeout(ctx.resume(), 1500);
			const buf = ctx.createBuffer(1, 1, 22050);
			const src = ctx.createBufferSource();
			src.buffer = buf;
			src.connect(ctx.destination);
			src.start(0);
		} catch {
			// жест мог уже истечь
		}
	} else if (audioCtxRef.current?.state === "suspended") {
		await withTimeout(audioCtxRef.current.resume().catch(() => {}), 1500);
	}
	if (audioPoolRef.current) {
		await Promise.all(audioPoolRef.current.map((el) => withTimeout(el.play().catch(() => {}), 1500)));
		return;
	}
	const els = [];
	for (let i = 0; i < size; i++) {
		const el = document.createElement("audio");
		el.setAttribute("playsinline", "");
		el.autoplay = true;
		el.style.display = "none";
		el.src = SILENT_WAV;
		document.body.appendChild(el);
		els.push(el);
	}
	audioPoolRef.current = els;
	await Promise.all(els.map((el) => withTimeout(el.play().catch(() => {}), 1500)));
}
