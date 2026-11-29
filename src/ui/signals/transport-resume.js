// Быстрое восстановление (ревью архитектуры, п. 4): раньше связь после возврата из фона, включения
// VPN или смены сети держалась только на пульсе и паузах переподключения — до ~35 с. Здесь —
// источники сигнала «пора проверить связь» и гашение дребезга (resume и online часто приходят
// парой). Что делать по сигналу, решает transport.js (resumeTransport): довести вход, разбудить
// relay, протолкнуть очередь.

export const RESUME_COOLDOWN_MS = 2000;

// Передний фронт с остыванием: первый сигнал — сразу, следующие в пределах cooldown — нет
// (тот же проход уже идёт и всё сделает).
export function createResumeTrigger({ onResume, cooldownMs = RESUME_COOLDOWN_MS, now = () => Date.now() }) {
	let last = -Infinity;
	return function trigger(reason) {
		const t = now();
		if (t - last < cooldownMs) return false;
		last = t;
		try {
			onResume(reason);
		} catch {
			// сбой одного прохода не должен отключать следующие сигналы
		}
		return true;
	};
}

// Подписаться на все источники. platform.lifecycle (web: visibilitychange/online; Capacitor:
// App resume/appStateChange + online) — основной путь; если у оболочки метод ещё не реализован
// (бросает), падаем на события страницы напрямую. pageshow с persisted — возврат из bfcache.
export function installResumeSources({ trigger, platform, doc = globalThis.document, win = globalThis }) {
	const offs = [];
	let haveResume = false;
	let haveNetwork = false;
	try {
		const off = platform?.lifecycle?.onResume?.(() => trigger("resume"));
		if (off !== undefined) {
			haveResume = true;
			if (typeof off === "function") offs.push(off);
		}
	} catch {
		// оболочка без lifecycle.onResume — ниже visibilitychange
	}
	try {
		const off = platform?.lifecycle?.onNetworkChange?.((online) => {
			if (online) trigger("online");
		});
		if (off !== undefined) {
			haveNetwork = true;
			if (typeof off === "function") offs.push(off);
		}
	} catch {
		// оболочка без onNetworkChange — ниже window online
	}
	if (!haveResume && doc?.addEventListener) {
		const onVis = () => {
			if (doc.visibilityState === "visible") trigger("visible");
		};
		doc.addEventListener("visibilitychange", onVis);
		offs.push(() => doc.removeEventListener("visibilitychange", onVis));
	}
	if (!haveNetwork && win?.addEventListener) {
		const onOnline = () => trigger("online");
		win.addEventListener("online", onOnline);
		offs.push(() => win.removeEventListener("online", onOnline));
	}
	if (win?.addEventListener) {
		const onShow = (e) => {
			if (e?.persisted) trigger("pageshow");
		};
		win.addEventListener("pageshow", onShow);
		offs.push(() => win.removeEventListener("pageshow", onShow));
	}
	return () => {
		for (const off of offs.splice(0)) {
			try {
				off();
			} catch {
				// уже снято
			}
		}
	};
}
