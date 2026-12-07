// Этап 48, п.5 (VOICE.md §3) — imperative shell: подписан на медиа+сигналинг,
// кормит события в reduce() (call-fsm.js), исполняет команды (маршрутизирует в
// media-controller.js/signaling-adapter.js, сам держит таймеры и EMIT-колбэк для UI).
// Написан Claude напрямую (оркестрация, интеграция, порядок эффектов — §5 VOICE.md).

import { reduce, RESTART_JITTER_RATIO, DEFAULT_RECOVERY_SAFETY_CAP_MS, RING_TIMEOUT, callEndStaysVisible } from "./call-fsm.js";
import { noteConnectedCallPeer } from "./call-media-path.js";
import { createMediaController as defaultCreateMediaController } from "./media-controller.js";
import * as defaultSignalingAdapter from "./signaling-adapter.js";
import { noteRelayReject } from "../transport/relay-clock.js";

const TIMER_EVENT_BY_NAME = {
	ring: "RING_TIMEOUT",
	connect: "CONNECT_TIMEOUT",
	restartTick: "RESTART_TICK",
	heartbeat: "HEARTBEAT_TICK",
};

// TZ-recovery-policy.md §4 — SEND_HANGUP выделен из общего
// SIGNAL_COMMAND_TYPES: это единственная сигнальная команда, которой нужен
// retry-с-дедлайном (см. sendHangupReliably ниже), остальные (SEND_OFFER/
// SEND_ANSWER/SEND_ICE/SEND_HEARTBEAT) по-прежнему at-most-once — рестарт
// ICE и так повторяется по расписанию §2, а heartbeat самой своей частотой
// (раз в CALL_HEARTBEAT_MS) переживает единичную потерю без отдельного retry.
const MEDIA_COMMAND_TYPES = new Set(["ACQUIRE_MIC", "CREATE_OFFER", "CREATE_ANSWER", "SET_REMOTE", "ADD_ICE", "DO_ICE_RESTART", "CLOSE_PC"]);
const SIGNAL_COMMAND_TYPES = new Set(["SEND_OFFER", "SEND_ANSWER", "SEND_ICE", "SEND_HEARTBEAT"]);
const RETRIABLE_SIGNAL_TYPES = new Set(["SEND_OFFER", "SEND_ANSWER", "SEND_ICE"]);
// Согласовано явно: publisher timeout=8с, reconnect backoff от 1с.
// Бюджет 25с — первая публикация может упереться в зомби-сокет (8с без OK),
// сокет закрывается, вторая попытка идёт уже по новому соединению (NAY-77).
// Поллинг 400мс — чаще минимального backoff релея. Гудок при этом 60с.
const SIGNAL_RETRY_BUDGET_MS = 25000;
const SIGNAL_RETRY_POLL_MS = 400;

// TZ-recovery-policy.md §2.2 — разброс ±30% на реальном таймере (не в чистом
// FSM, которое обязано быть детерминированным — см. call-fsm.js). Применяется
// только к каденции попыток восстановления, не к ring/connect/heartbeat.
// random — DI (тот же приём, что уже применяется в room-session.js): без
// него — настоящий Math.random, с ним — тесты фиксируют расписание попыток
// и проверяют его на точные секунды, а не "где-то в пределах ±30%".
function applyJitter(ms, ratio, random) {
	const spread = ms * ratio;
	return ms - spread + random() * spread * 2;
}

// §4 — единственное ограничение relay, которое касается ретрая: strfry
// отклоняет эфемерные события старше 60с от created_at (rejectEphemeralEventsOlderThanSeconds,
// server/strfry/strfry.conf) — SEND_HANGUP пересобирается (новый created_at)
// на каждую попытку, поэтому это не дедлайн relay, а именно дедлайн ТЗ
// ("не позже 60 секунд"), число совпадает не случайно.
const HANGUP_DELIVERY_DEADLINE_MS = 60000;
const HANGUP_RETRY_INTERVAL_MS = 3000;

// НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ (живое использование) — ENDED терминален в чистом
// call-fsm.js (игнорирует вообще все события, I5), но VOICE.md §1.1 буквально:
// "ENDED после очистки ресурсов переходит в IDLE (новый звонок начинается из
// IDLE)" — это ответственность runtime, не reduce(). Без явного возврата ни
// следующий исходящий, ни входящий звонок не обрабатывался бы вовсе (плюс
// UI-плашка "Звонок завершён" висела бы бесконечно — второй найденный баг,
// закрыт тем же fix'ом). Короткая пауза даёт пользователю увидеть причину.
// no_answer / connect_failed / signal_failed паузу не ставят: 3 с человек
// не успевает прочитать, а оверлей сам исчезает (NAY-129).
const ENDED_AUTO_RESET_MS = 3000;

const ABORT_TRANSITION = Symbol("abort-transition");

function idleState() {
	return { name: "IDLE", role: null, sessionId: null, peerPubkey: null, polite: null, restartCount: 0, reason: null };
}

// createMediaController/signalingAdapter — инъецируемые (тесты подставляют фейки,
// тот же DI-приём, что media-controller.js/signaling-adapter.js сами используют
// для RTCPeerConnection/getUserMedia). setTimeoutImpl/clearTimeoutImpl — DI по той
// же причине (детерминированные тесты таймеров без реального ожидания).
export function createCallRuntime(options = {}) {
	const {
		myPubkey,
		privKey,
		publish,
		hTopic, // Rooms, этап 4 (ROOMS-SPEC §5.3) — undefined для обычных 1:1-звонков, тег h не добавляется
		onStateChange = () => {},
		// Микрофон не достался: { role, micError }. caller — звонок уже
		// завершён (reason mic_unavailable), callee — разговор идёт без
		// нашего голоса. UI показывает предупреждение.
		onMicUnavailable = () => {},
		createMediaController = defaultCreateMediaController,
		signalingAdapter = defaultSignalingAdapter,
		setTimeoutImpl = (...args) => setTimeout(...args),
		clearTimeoutImpl = (...args) => clearTimeout(...args),
		// TZ-diag-trace.md §0.1/§0.3 — DI, не импорт трассировщика; ни один из
		// перехватов ниже НЕ меняет то, что уже было (в частности — не чинит
		// call-runtime.js:118-124: сбой публикации по-прежнему только
		// console.warn, команда по-прежнему теряется, если релей её отверг).
		// getRelayState — необязательный снимок состояния сокета к релею
		// (relay-pool.js's getState()) в момент исполнения SEND_*-команды.
		onTrace,
		getRelayState,
		// OK false с острова: постоянный отказ (whitelist, event too large) не
		// крутим 25 с. Часы — noteRelayReject, следующая подпись уже со сдвигом.
		onSignalRejected = () => {},
		// TZ-recovery-policy.md §2.4 — предохранитель, настраиваемый: значение
		// по умолчанию соответствует call-fsm.js's DEFAULT_RECOVERY_SAFETY_CAP_MS,
		// но вызывающая сторона (UI-настройка) может передать null/Infinity —
		// "без предела, пока вкладка открыта", как и просило задание вторым
		// вариантом.
		safetyCapMs = DEFAULT_RECOVERY_SAFETY_CAP_MS,
		random = Math.random,
		...mediaOptions
	} = options;

	function trace(ev, payload) {
		if (!onTrace) return;
		try {
			onTrace(ev, payload);
		} catch {
			// TZ §0.5 — сбой трассировки не должен долетать до звонка
		}
	}

	let state = idleState();
	const timers = new Map(); // name -> timer id
	let endedResetTimerId = null;
	let dispatchChain = Promise.resolve();
	let outgoingSeq = 0;
	// TZ-recovery-policy.md §3 — бухгалтерия "жив ли собеседник" ЦЕЛИКОМ здесь
	// (call-fsm.js чистое ядро, часов не имеет). reconnectingStartedAt — момент
	// входа в текущий эпизод RECONNECTING (null вне его), нужен для §2.2's фаз
	// каденции и §2.4's предохранителя. lastPeerAliveAt — момент последнего
	// доказательства, что собеседник жив (любое REMOTE_*-событие); засеивается
	// оптимистично в момент входа в RECONNECTING (мы только что были CONNECTED
	// — собеседник заведомо был жив секунду назад), см. §3: "либо мы ещё ни
	// разу его не теряли в этом эпизоде".
	let reconnectingStartedAt = null;
	let lastPeerAliveAt = null;
	// Холодный старт (живой прогон 12.11.2026, NAY-75): приложение ещё в IDLE,
	// а trickle-кандидаты kind 20075 приходят на несколько миллисекунд раньше
	// offer. needsSessionCheck в call-fsm.js выкидывает REMOTE_ICE с чужим
	// (ещё не созданным) sessionId. MediaController их не видит, после answer
	// iceState остаётся new и срабатывает CONNECT_TIMEOUT. Держим кандидаты
	// по sessionId, пока не появится своя сессия, и тогда отдаём их в ADD_ICE
	// уже после SET_REMOTE. Чужую сессию к текущему звонку не примешиваем.
	const EARLY_ICE_MAX_PER_SESSION = 64;
	const EARLY_ICE_MAX_SESSIONS = 8;
	const earlyIce = new Map();

	function pruneEarlyIce(now) {
		for (const [sid, list] of earlyIce) {
			const fresh = list.filter((item) => now - item.at < RING_TIMEOUT);
			if (fresh.length === 0) earlyIce.delete(sid);
			else earlyIce.set(sid, fresh);
		}
	}

	function rememberEarlyIce(sessionId, candidate) {
		if (candidate == null) return;
		const now = Date.now();
		pruneEarlyIce(now);
		let list = earlyIce.get(sessionId);
		if (!list) {
			while (earlyIce.size >= EARLY_ICE_MAX_SESSIONS) {
				const oldest = earlyIce.keys().next().value;
				earlyIce.delete(oldest);
			}
			list = [];
			earlyIce.set(sessionId, list);
		}
		list.push({ candidate, at: now });
		if (list.length > EARLY_ICE_MAX_PER_SESSION) list.splice(0, list.length - EARLY_ICE_MAX_PER_SESSION);
	}

	function takeEarlyIce(sessionId) {
		const list = earlyIce.get(sessionId);
		earlyIce.delete(sessionId);
		if (!list) return [];
		const now = Date.now();
		return list.filter((item) => now - item.at < RING_TIMEOUT).map((item) => item.candidate);
	}

	function resetToIdle() {
		if (endedResetTimerId !== null) {
			clearTimeoutImpl(endedResetTimerId);
			endedResetTimerId = null;
		}
		if (state.name !== "ENDED") return; // уже сброшено (ручной dismiss опередил таймер) или новый звонок
		state = idleState();
		onStateChange("IDLE");
	}

	// НАЙДЕНО ЖИВЫМ E2E — команды одного перехода ОБЯЗАНЫ исполняться строго
	// последовательно, не "запустить и забыть": ACQUIRE_MIC добавляет трек в
	// RTCPeerConnection, CREATE_OFFER следом должен УВИДЕТЬ уже добавленный трек.
	// Без await'а оба вызова стартуют почти одновременно (оба — async-функции,
	// синхронный код до первого await выполняется сразу) — CREATE_OFFER нередко
	// успевал создать offer РАНЬШЕ, чем ACQUIRE_MIC's addTrack — SDP без media-
	// секций, ICE вообще не собирался (звонок молча "тикал" 15с до CONNECT_TIMEOUT).
	function dispatch(event) {
		const run = () => runDispatch(event);
		dispatchChain = dispatchChain.then(run, run);
		return dispatchChain;
	}

	async function runDispatch(event) {
		const prevState = state;

		// TZ-recovery-policy.md §4 — REMOTE_HANGUP, пришедший когда FSM уже в
		// IDLE (запоздавшее завершение — ровно тот случай из 10-LIVE-INCIDENT
		// §11.5, где REMOTE_HANGUP пришёл на 68с позже: человек на дальнем
		// конце вручную положил трубку, дозвониться до уже сброшенного здесь
		// состояния не может ничего изменить, но и молча теряться не должен).
		if (event.type === "REMOTE_HANGUP" && prevState.name === "IDLE") {
			trace("late-remote-hangup", { sessionId: event.sessionId ?? null });
		}

		// §3 — любое событие с признаками "от собеседника" продлевает окно
		// его жизни. Список — все Σ_in-B (входящий сигналинг), не только
		// heartbeat: обычный ICE-кандидат или offer доказывает жизнь ничуть не
		// хуже отдельного heartbeat-сигнала.
		if (event.type === "REMOTE_ICE" || event.type === "REMOTE_OFFER" || event.type === "REMOTE_ANSWER" || event.type === "REMOTE_HEARTBEAT") {
			lastPeerAliveAt = Date.now();
		}

		// §1/§3 — вход в RECONNECTING: засеваем оба таймера бухгалтерии ЗДЕСЬ,
		// а не в call-fsm.js (у чистого ядра нет часов). Проверяем ПЕРЕХОД, а
		// не итоговое состояние — событие ICE_DISCONNECTED/ICE_FAILED, пришедшее
		// НЕ из CONNECTED (например уже в RECONNECTING — второй ICE_FAILED
		// подряд), не должно пересеивать окно заново.
		if (prevState.name === "CONNECTED" && (event.type === "ICE_DISCONNECTED" || event.type === "ICE_FAILED")) {
			reconnectingStartedAt = Date.now();
			lastPeerAliveAt = Date.now();
		}

		const relayStateNow = getRelayState ? getRelayState() : "connected"; // без getRelayState (старые тесты) — считаем транспорт всегда живым, как было раньше
		const transportConnected = relayStateNow === "connected" || relayStateNow === "subscribed" || relayStateNow === "authenticating";

		// RESTART_TICK — единственное событие, которому нужны вычисленные
		// снаружи числа (§2.1/§2.2/§2.3/§2.4/§3): call-fsm.js сравнивает их с
		// именованными порогами, но само не вычисляет.
		if (event.type === "RESTART_TICK") {
			event = {
				...event,
				transportConnected,
				peerSilentMs: lastPeerAliveAt !== null ? Date.now() - lastPeerAliveAt : null,
				elapsedReconnectingMs: reconnectingStartedAt !== null ? Date.now() - reconnectingStartedAt : 0,
			};
			trace("restart-decision", {
				sessionId: event.sessionId,
				transportConnected,
				peerSilentMs: event.peerSilentMs,
				elapsedReconnectingMs: event.elapsedReconnectingMs,
			});
		}

		// Кандидат раньше сессии — не в reduce (там он станет ignore). Буфер
		// по sessionId, применение — когда сессия наконец совпадёт.
		if (event.type === "REMOTE_ICE" && event.sessionId && event.sessionId !== state.sessionId) {
			rememberEarlyIce(event.sessionId, event.candidate);
			trace("early-ice", { sessionId: event.sessionId, buffered: true });
			return;
		}

		const result = reduce(state, event);
		state = result.state;
		if (state.name === "CONNECTED" && state.peerPubkey) noteConnectedCallPeer(state.peerPubkey);
		if (state.sessionId && state.sessionId !== prevState.sessionId) {
			outgoingSeq = 0;
		}

		// Выход из эпизода RECONNECTING (восстановились или завершились) —
		// обнулить бухгалтерию, чтобы следующий эпизод (новый обрыв того же
		// звонка) считал фазы §2.2 заново, с нуля.
		if (prevState.name === "RECONNECTING" && state.name !== "RECONNECTING") {
			reconnectingStartedAt = null;
		}

		// TZ §2.3 — переход целиком: откуда/куда/по какому событию/причина/
		// restartCount на этот момент. call-fsm.js сам не тронут ни строкой —
		// reduce() вызывается ровно как раньше, трассировка читает уже готовый
		// result, ничего в нём не меняя.
		trace("fsm-transition", {
			sessionId: state.sessionId ?? prevState.sessionId,
			peerPubkey: state.peerPubkey ?? prevState.peerPubkey,
			from: prevState.name,
			to: state.name,
			event: event.type,
			reason: state.reason ?? null,
			restartCount: state.restartCount,
		});
		for (const command of result.commands) {
			if ((await executeCommand(command)) === ABORT_TRANSITION) break;
		}

		// Сессия только что появилась (offer после ранних ICE, в том числе
		// glare на чужой sessionId). Повторный dispatch встаёт в ту же очередь
		// следом за этим переходом: SET_REMOTE уже дождались, ADD_ICE видит
		// remoteDescription. Не await'им — иначе очередь dispatch замкнётся
		// сама на себя.
		if (state.sessionId && state.sessionId !== prevState.sessionId) {
			const queued = takeEarlyIce(state.sessionId);
			for (const candidate of queued) {
				void dispatch({ type: "REMOTE_ICE", sessionId: state.sessionId, candidate });
			}
		}
	}

	// media-controller.js создаётся ЗДЕСЬ (не снаружи) — его onEvent обязан звать
	// dispatch, а dispatch определён в этой же функции; порядок объявлений в JS не
	// мешает (function-объявление уже доступно на момент вызова createMediaController).
	// onTrace явно докидывается сюда отдельно от ...mediaOptions — он уже
	// вынут из options деструктуризацией выше (нужен и здесь, для fsm/command-
	// трассировки, и в media-controller.js, для pc-уровневой).
	const mediaController = createMediaController({ ...mediaOptions, onEvent: (event) => dispatch(event), onTrace });

	function clearNamedTimer(name) {
		const id = timers.get(name);
		if (id !== undefined) {
			clearTimeoutImpl(id);
			timers.delete(name);
		}
	}

	function clearAllTimers() {
		for (const id of timers.values()) clearTimeoutImpl(id);
		timers.clear();
	}

	function startTimer(name, ms) {
		clearNamedTimer(name); // на случай повторного START_TIMER тем же именем
		const sessionIdAtStart = state.sessionId;
		// §2.2 — разброс ±30% ТОЛЬКО на каденцию попыток восстановления: обе
		// стороны звонка иначе били бы рестарт синхронно (задание явно этого
		// требует — "чтобы две стороны не били синхронно"). ring/connect/
		// heartbeat — точные, джиттер им не нужен и не запрошен.
		const armedMs = name === "restartTick" ? Math.max(0, Math.round(applyJitter(ms, RESTART_JITTER_RATIO, random))) : ms;
		trace("timer", { name, ms: armedMs, phase: "armed", sessionId: sessionIdAtStart });
		const id = setTimeoutImpl(() => {
			timers.delete(name);
			trace("timer", { name, ms: armedMs, phase: "fired", sessionId: sessionIdAtStart });
			dispatch({ type: TIMER_EVENT_BY_NAME[name], sessionId: sessionIdAtStart });
		}, armedMs);
		timers.set(name, id);
	}

	// TZ §4 — из SDP в трассировку идут только строки a=ice-ufrag (видно, был
	// ли реальный ICE-рестарт) и a=candidate; полный текст SDP сюда не передаётся
	// вообще, даже временно — вырезка происходит здесь, до записи.
	function extractSdpTraceFields(sdp) {
		const text = sdp?.sdp;
		if (typeof text !== "string") return {};
		const ufrag = /^a=ice-ufrag:(.+)$/m.exec(text)?.[1] ?? null;
		const candidateLines = text.match(/^a=candidate:.+$/gm) ?? [];
		return { iceUfrag: ufrag, candidateCount: candidateLines.length };
	}

	// TZ-recovery-policy.md §4 — SEND_HANGUP отдельно от остальных сигнальных
	// команд: если публикация не удалась, ставим в очередь и повторяем, пока
	// не доставим или не истечёт HANGUP_DELIVERY_DEADLINE_MS (60с — предел
	// strfry на возраст эфемерного события, см. константу выше). ctx
	// захватывается ДО первого await — state.peerPubkey/sessionId к моменту
	// повтора (секунды спустя) уже могут быть стёрты автосбросом ENDED->IDLE
	// (ENDED_AUTO_RESET_MS=3000, ниже) — реальный сетевой сбой длиннее.
	async function sendHangupReliably(ctx) {
		const deadline = Date.now() + HANGUP_DELIVERY_DEADLINE_MS;
		let attempt = 0;
		for (;;) {
			attempt += 1;
			const relayStateBefore = getRelayState ? getRelayState() : undefined;
			trace("command", { name: "SEND_HANGUP", phase: "start", sessionId: ctx.sessionId, attempt, relayState: relayStateBefore });
			try {
				const result = await signalingAdapter.execute({ type: "SEND_HANGUP" }, { privKey, peerPubkey: ctx.peerPubkey, sessionId: ctx.sessionId, publish, hTopic });
				trace("command", { name: "SEND_HANGUP", phase: "ok", sessionId: ctx.sessionId, attempt, relayOk: result?.ok, relayReason: result?.reason, eventId: result?.eventId });
				return;
			} catch (e) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					trace("command", { name: "SEND_HANGUP", phase: "dropped", sessionId: ctx.sessionId, attempt, errorMessage: String(e?.message ?? e) });
					console.warn("call-runtime: SEND_HANGUP не доставлен за отведённое время, отброшен", e);
					return;
				}
				trace("command", { name: "SEND_HANGUP", phase: "error", sessionId: ctx.sessionId, attempt, errorMessage: String(e?.message ?? e) });
				await new Promise((resolve) => setTimeoutImpl(resolve, Math.min(HANGUP_RETRY_INTERVAL_MS, remaining)));
			}
		}
	}

	function sleep(ms) {
		return new Promise((resolve) => setTimeoutImpl(resolve, ms));
	}

	async function publishSignal(command, ctx = {}) {
		const seq = ++outgoingSeq;
		const peerPubkey = ctx.peerPubkey ?? state.peerPubkey;
		const sessionId = ctx.sessionId ?? state.sessionId;
		const relayStateBefore = getRelayState ? getRelayState() : undefined;
		trace("command", { name: command.type, phase: "start", sessionId, relayState: relayStateBefore, seq });
		const started = Date.now();
		try {
			const result = await signalingAdapter.execute(
				{ ...command, seq },
				{ privKey, peerPubkey, sessionId, publish, hTopic },
			);
			const tookMs = Date.now() - started;
			const sdpFields = command.sdp ? extractSdpTraceFields(command.sdp) : {};
			trace("command", {
				name: command.type,
				phase: "ok",
				sessionId,
				relayOk: result?.ok,
				relayReason: result?.reason,
				eventId: result?.eventId,
				seq,
				...sdpFields,
			});
			trace("publish-result", {
				commandType: command.type,
				sessionId,
				ok: result?.ok !== false,
				reason: result?.reason ?? null,
				tookMs,
			});
			return result;
		} catch (e) {
			const tookMs = Date.now() - started;
			trace("command", { name: command.type, phase: "error", sessionId, errorMessage: String(e?.message ?? e), seq });
			trace("publish-result", {
				commandType: command.type,
				sessionId,
				ok: false,
				reason: String(e?.message ?? e),
				tookMs,
			});
			throw e;
		}
	}

	async function executeSignalCommand(command) {
		const sessionIdAtStart = state.sessionId;
		const nameAtStart = state.name;
		const peerAtStart = state.peerPubkey;
		const deadline = Date.now() + SIGNAL_RETRY_BUDGET_MS;
		let lastReason = "";
		let clockTries = 0;
		while (Date.now() < deadline) {
			if (state.sessionId !== sessionIdAtStart || state.name !== nameAtStart) return;
			if (transportAlive()) {
				try {
					const result = await publishSignal(command, { peerPubkey: peerAtStart, sessionId: sessionIdAtStart });
					if (result?.ok !== false) return;
					lastReason = String(result?.reason || "");
					const kind = noteRelayReject(lastReason);
					if (kind === "permanent") break;
					// Часы сдвинуты. Следующая подпись берёт relayNowSec() сразу,
					// без паузы: 25 с одних и тех же created_at остров не примет.
					if (kind === "clock-behind" || kind === "clock-ahead") {
						clockTries += 1;
						if (clockTries <= 8) continue;
						break;
					}
				} catch (err) {
					lastReason = String(err?.message ?? err);
					// повторим, пока жив транспорт и не истёк бюджет
				}
			}
			if (state.sessionId !== sessionIdAtStart || state.name !== nameAtStart) return;
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			await sleep(Math.min(SIGNAL_RETRY_POLL_MS, remaining));
		}
		console.warn(`call-runtime: сигнальная команда ${command.type} не доставлена за ${SIGNAL_RETRY_BUDGET_MS}мс`);
		if (state.sessionId !== sessionIdAtStart || state.name !== nameAtStart) return;
		if (lastReason && (command.type === "SEND_OFFER" || command.type === "SEND_ANSWER")) {
			try {
				onSignalRejected(lastReason.slice(0, 180));
			} catch {
				// текст отказа не должен прятать сам конец звонка
			}
		}
		// ICE-кандидат можно потерять: разговор ещё может собраться. Оффер и
		// ответ без доставки до нужного релея — это не «не ответили».
		if (command.type === "SEND_OFFER" || command.type === "SEND_ANSWER") {
			void dispatch({ type: "SIGNAL_NOT_DELIVERED", sessionId: sessionIdAtStart });
		}
	}

	function transportAlive() {
		const s = getRelayState ? getRelayState() : "connected";
		return s === "connected" || s === "subscribed" || s === "authenticating";
	}

	async function executeCommand(command) {
		if (command.type === "SEND_HANGUP") {
			void sendHangupReliably({ peerPubkey: state.peerPubkey, sessionId: state.sessionId });
			return;
		}
		if (MEDIA_COMMAND_TYPES.has(command.type)) {
			if (command.type === "CLOSE_PC") clearAllTimers(); // защита от осиротевших grace/backoff/restartTick таймеров
			// §2.3 — recreate/forceRelay относятся только к DO_ICE_RESTART, но
			// безобидно спредить их всегда (undefined для остальных команд).
			const extraFields = command.type === "DO_ICE_RESTART" ? { recreate: command.recreate, forceRelay: command.forceRelay } : {};
			trace("command", { name: command.type, phase: "start", sessionId: state.sessionId, ...extraFields });
			try {
				await mediaController.execute(command);
				trace("command", { name: command.type, phase: "ok", sessionId: state.sessionId, ...extraFields });
			} catch (e) {
				// TZ-diag-trace §0.1 запрещал чинить сбои медиа-команд В РАМКАХ
				// задачи трассировки (чтобы замер видел их). Трассировка сбоя
				// сохранена как есть; прочие команды по-прежнему только warn.
				trace("command", { name: command.type, phase: "error", sessionId: state.sessionId, ...extraFields, errorMessage: String(e?.message ?? e) });
				console.warn(`call-runtime: медиа-команда ${command.type} упала`, e);
				// Исключение — микрофон (живой случай 2026-10-20): молча
				// проглоченный сбой давал offer без аудио и 15 с «соединения».
				if (command.type === "ACQUIRE_MIC") return handleMicUnavailable(e);
			}
			return;
		}
		if (SIGNAL_COMMAND_TYPES.has(command.type)) {
			if (RETRIABLE_SIGNAL_TYPES.has(command.type)) void executeSignalCommand(command);
			else void publishSignal(command).catch(() => {});
			return;
		}
		if (command.type === "START_TIMER") {
			startTimer(command.name, command.ms);
			return;
		}
		if (command.type === "CANCEL_TIMER") {
			clearNamedTimer(command.name);
			return;
		}
		if (command.type === "EMIT") {
			onStateChange(command.stateName, command.reason);
			if (command.stateName === "ENDED" && !callEndStaysVisible(command.reason)) {
				endedResetTimerId = setTimeoutImpl(resetToIdle, ENDED_AUTO_RESET_MS);
			}
		}
	}

	function handleMicUnavailable(e) {
		const micError = e?.micError ?? "unknown";
		const role = state.role;
		trace("mic-unavailable", { sessionId: state.sessionId, role, micError });
		try {
			onMicUnavailable({ role, micError });
		} catch {
			// UI-колбэк не должен ломать звонок
		}
		if (role === "caller") {
			// Остаток перехода (CREATE_OFFER, ring-таймер, EMIT) не исполняем —
			// собеседнику не должен уйти offer без нашего голоса. Событие
			// встаёт в очередь dispatch следом за текущим переходом.
			void dispatch({ type: "MIC_UNAVAILABLE", micError, sessionId: state.sessionId });
			return ABORT_TRANSITION;
		}
		// callee: CREATE_ANSWER идёт дальше — ответ с recvonly audio, разговор
		// работает в одну сторону (мы слышим собеседника).
		return undefined;
	}

	// --- Публичный API: пользовательские действия (Σ_in-A, §1.3 VOICE.md) ---
	function placeCall(peerPubkey) {
		return dispatch({ type: "USER_PLACE_CALL", peerPubkey, myPubkey, safetyCapMs, sessionId: crypto.randomUUID() });
	}
	function accept() {
		return dispatch({ type: "USER_ACCEPT", sessionId: state.sessionId });
	}
	function reject() {
		return dispatch({ type: "USER_REJECT", sessionId: state.sessionId });
	}
	function hangup() {
		return dispatch({ type: "USER_HANGUP", sessionId: state.sessionId });
	}

	// --- Входящий сигналинг (kind 20075) — сырое nostr-событие с relay. Вызывающий
	// код (transport.js, будущая подписка) передаёт события сюда как есть. ---
	function handleIncomingSignal(event) {
		let payload;
		try {
			payload = signalingAdapter.parseCallSignalEvent(event, privKey);
		} catch {
			return; // не наш сигнал / повреждён / чужим ключом — молча пропустить
		}
		const fsmEvent = signalingAdapter.toFsmEvent(payload, event.pubkey, myPubkey);
		if (!fsmEvent) return;
		// Живой баг "звонок-призрак" (найден live-тестом, 2026-10-04): offer,
		// доставленный с опозданием (reconnect после сна/фона телефона — своя
		// подписка ловит бэклог с опозданием, см. transport.js's callSignalSubscriber),
		// попадал в IDLE и безусловно запускал INCOMING_RINGING — хотя звонящий
		// к этому моменту уже сам сдался по RING_TIMEOUT и закрыл сессию
		// (reduceOutgoingRinging/RING_TIMEOUT). toFsmEvent не нёс created_at
		// вовсе — FSM не могла отличить свежий offer от протухшего. Порог — тот
		// же RING_TIMEOUT, что и у самого звонящего: отвечать на offer старше
		// времени, за которое вызывающий сам сдаётся, нечем — звонить уже
		// некому. Только REMOTE_OFFER (единственный тип, создающий НОВУЮ сессию
		// из IDLE, см. call-fsm.js's reduceIdle) — остальные типы сигналов для
		// уже закрытой/неизвестной сессии и так падают в ignore() безвредно.
		if (fsmEvent.type === "REMOTE_OFFER" && typeof event.created_at === "number") {
			const ageMs = Date.now() - event.created_at * 1000;
			if (ageMs > RING_TIMEOUT) return;
		}
		// safetyCapMs нужен только REMOTE_OFFER (создаёт сессию с нуля, §2.4) —
		// безобидно приклеивать всегда, reduceIdle читает поле только там.
		dispatch({ ...fsmEvent, safetyCapMs });
	}

	function getState() {
		return state;
	}

	function getInboundAudioStats() {
		return mediaController.getInboundAudioStats?.() ?? Promise.resolve(null);
	}

	function closeNow() {
		clearAllTimers();
		return mediaController.execute({ type: "CLOSE_PC" });
	}

	return { placeCall, accept, reject, hangup, handleIncomingSignal, getState, getInboundAudioStats, closeNow, dismissEnded: resetToIdle };
}
