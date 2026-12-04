import { useEffect, useRef, useState } from "preact/hooks";
import { callState, callSignalFailureDetail, localMediaStream, remoteMediaStream, acceptCall, rejectCall, hangupCall, dismissEndedCall, micProblem, micProblemFor, micUnavailableMessage } from "../signals/call.js";
import IconMicrophoneSlash from "../icons/microphone-slash.jsx";
import { profiles } from "../signals/contacts.js";
import IconPhoneCall from "../icons/phone-call.jsx";
import IconPhoneHangup from "../icons/phone-hangup.jsx";
import IconCross from "../icons/cross.jsx";
import { RINGTONE_DATA_URI } from "../../domain/calls/ringtone-asset.js";
import { t } from "../signals/i18n.js";
import { isTraceEnabled, record as traceRecord } from "../../core/diag/call-trace.js";
import { RESTART_PHASE1_END_MS } from "../../domain/calls/call-fsm.js";
import { createCallLevelMeter, levelToHeight } from "../../domain/calls/call-level-meter.js";
import { getPlatform } from "../../platform/index.js";

// Этап 48, п.6 — persistent-компонент уровня app.jsx (тот же архитектурный
// принцип, что ToastHost, этап 47): входящий звонок обязан быть виден с ЛЮБОГО
// экрана, идущий звонок остаётся на экране, пока пользователь листает другие
// разделы. Один компонент, четыре визуальных режима по callState.value.name.

function displayName(pubkey) {
	if (!pubkey) return "";
	return profiles.value[pubkey]?.name?.trim() || `${pubkey.slice(0, 8)}…`;
}

// Серия правок 5 — фото собеседника (profile.picture из kind:0, тот же
// источник, что PersonAvatar в nav-groups.jsx) вместо одной буквы; нет фото
// или не загрузилось — буква, как раньше.
function PeerAvatar({ pubkey, className }) {
	const picture = profiles.value[pubkey]?.picture;
	const [broken, setBroken] = useState(false);
	if (picture && !broken) return <img class={className} src={picture} alt="" onError={() => setBroken(true)} />;
	return (
		<div class={`${className} row`} style={{ "--align": "center", justifyContent: "center" }} aria-hidden="true">
			{(displayName(pubkey) || "?").trim().charAt(0).toUpperCase()}
		</div>
	);
}

// Один общий индикатор на двоих (выбор пользователя 2026-10-21): показывает того, кто говорит
// сейчас — громче из своего микрофона и собеседника, с удержанием ~400 мс
// (domain/calls/call-level-meter.js). Раньше брался только поток собеседника, свой голос не
// виден никогда, а AudioContext без resume() мог молчать (живой прогон 0.0.27, Android).
// Свой голос — приглушённым цветом (--muted), собеседник — акцентом. Размер прежний, 120×28.
const WAVE_BARS = 24;

function Waveform({ local, remote }) {
	const canvasRef = useRef(null);
	const meterRef = useRef(null);

	// Один контекст на всё время показа плашки; закрывается при размонтировании.
	useEffect(() => {
		const meter = createCallLevelMeter();
		meterRef.current = meter;
		if (!meter) return undefined;
		const rootStyle = getComputedStyle(document.documentElement);
		const colors = {
			remote: rootStyle.getPropertyValue("--accent").trim() || "currentColor",
			local: rootStyle.getPropertyValue("--muted").trim() || "currentColor",
		};
		const history = new Array(WAVE_BARS).fill(0);
		let lastSource = "remote";
		let raf;

		function draw() {
			const canvas = canvasRef.current;
			const { source, level } = meter.sample(performance.now());
			if (source) lastSource = source;
			history.push(levelToHeight(level));
			history.shift();
			if (canvas) {
				const g = canvas.getContext("2d");
				g.clearRect(0, 0, canvas.width, canvas.height);
				g.fillStyle = colors[lastSource];
				const barWidth = canvas.width / WAVE_BARS;
				for (let i = 0; i < WAVE_BARS; i++) {
					const h = Math.max(2, history[i] * canvas.height);
					g.fillRect(i * barWidth, (canvas.height - h) / 2, Math.max(1, barWidth - 1), h);
				}
			}
			raf = requestAnimationFrame(draw);
		}
		draw();

		// TZ-diag-trace.md §2.6 — состояние AudioContext раз в 10с (контекст индикатора, не путь
		// воспроизведения: RemoteAudio ниже — обычный <audio>). Только при включённой трассировке.
		let audioStateInterval = null;
		if (isTraceEnabled()) {
			audioStateInterval = setInterval(() => traceRecord("audio-context", { state: meter.state }), 10000);
		}

		return () => {
			cancelAnimationFrame(raf);
			if (audioStateInterval) clearInterval(audioStateInterval);
			meter.close();
			meterRef.current = null;
		};
	}, []);

	// Смена потоков (ICE-рестарт, новый трек собеседника) — перепривязка анализаторов, без нового контекста.
	useEffect(() => {
		meterRef.current?.setStreams({ local, remote });
	}, [local, remote]);

	return <canvas ref={canvasRef} width={120} height={28} class="call-waveform" aria-hidden="true" />;
}

// НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ (живое использование) — звука не было ВООБЩЕ: track
// собеседника доходил (ontrack в media-controller.js), стрим сохранялся в
// remoteMediaStream, но нигде реально НЕ проигрывался — Waveform выше только
// АНАЛИЗИРУЕТ поток (AnalyserNode), не воспроизводит его. Без явного <audio>
// с srcObject звук так и не звучит, сколько разрешений браузеру ни давай.
// muted — TZ-recovery-policy.md §6: во время RECONNECTING собственный микрофон
// НЕ трогаем (см. media-controller.js doIceRestart — трек живёт между
// попытками), а вот воспроизведение собеседника глушим здесь, в UI: пока ICE
// разорван, remoteMediaStream всё ещё держит СТАРЫЙ MediaStream (иногда с
// последним, уже неактуальным кадром/остатком буфера) — явный mute убирает
// любой шанс призрачного звука до реального восстановления медиапотока.
function RemoteAudio({ stream, muted = false }) {
	const audioRef = useRef(null);
	useEffect(() => {
		const el = audioRef.current;
		if (!el || !stream) return;
		el.srcObject = stream;
		el.play().catch(() => {}); // автоплей может потребовать жеста — клик "Принять"/"Позвонить" его уже дал
		return () => {
			el.srcObject = null;
		};
	}, [stream]);
	return <audio ref={audioRef} autoPlay muted={muted} style={{ display: "none" }} />;
}

// НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ (живое использование) — во время дозвона не звучало
// НИЧЕГО ни у звонящего (OUTGOING_RINGING, гудки/ринг-бэк), ни у принимающего
// (INCOMING_RINGING, рингтон) — RemoteAudio выше начинает проигрывать голос
// собеседника только ПОСЛЕ CONNECTED, до этого момента полная тишина. Один и
// тот же файл на обеих сторонах (пользователь подтвердил), зациклен нативным
// loop — не нужен JS-таймер перезапуска. Компонент монтируется ТОЛЬКО внутри
// ветки рендера RINGING (см. ниже) — переход в любое другое состояние
// размонтирует его вместе со всей веткой, что само по себе останавливает звук
// (cleanup эффекта), без отдельной логики "стоп по состоянию".
function RingtoneAudio() {
	const audioRef = useRef(null);
	useEffect(() => {
		const el = audioRef.current;
		if (!el) return;
		// Свой рингтон заиграл — системное уведомление больше не нужно,
		// иначе два звука разом. Если автоплей запрещён, уведомление
		// остаётся единственным рингтоном до ответа (NAY-75).
		el.play().then(() => {
			Promise.resolve(getPlatform().push.dismissIncomingCall?.()).catch(() => {});
		}).catch(() => {});
		return () => {
			el.pause();
		};
	}, []);
	return <audio ref={audioRef} src={RINGTONE_DATA_URI} loop style={{ display: "none" }} />;
}

// Тикающий таймер длительности — callState (FSM) не несёт временных меток (§1.2
// VOICE.md заморожен, не трогаем), поэтому "с какого момента считать" живёт
// здесь, локально в UI, а не в состоянии автомата.
function CallDuration({ startedAt }) {
	const [, forceTick] = useState(0);
	useEffect(() => {
		const id = setInterval(() => forceTick((n) => n + 1), 1000);
		return () => clearInterval(id);
	}, []);
	const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
	const mm = String(Math.floor(seconds / 60)).padStart(2, "0");
	const ss = String(seconds % 60).padStart(2, "0");
	return (
		<span>
			{mm}:{ss}
		</span>
	);
}

// TZ-recovery-policy.md §1/§6 — две под-фазы RECONNECTING для UI: "короткая"
// (секундомер, часто напоминает — сбой ещё выглядит как обычный обрыв) и
// "длинная" (после RESTART_PHASE1_END_MS — та же граница, что call-fsm.js
// использует для роста интервала попыток, §2.2 — переиспользуем её же, не
// заводим отдельную). НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ (10-LIVE-INCIDENT §... "звонок
// компьютера самому себе"): реконнект визуально путался с исходящим вызовом —
// здесь отдельная, узнаваемая плашка (не переиспользует call-overlay-ringing).
function ReconnectPanel({ since }) {
	const [, forceTick] = useState(0);
	useEffect(() => {
		const id = setInterval(() => forceTick((n) => n + 1), 1000);
		return () => clearInterval(id);
	}, []);
	const elapsedMs = Math.max(0, Date.now() - since);
	const isLong = elapsedMs >= RESTART_PHASE1_END_MS;
	// Заголовок ("Переподключение…", строка ниже в CallOverlay) уже называет
	// происходящее — короткая фаза добавляет только секундомер (не дублирует
	// текст словами), длинная фаза заменяет секундомер спокойным пояснением
	// (§6 — тикающий счётчик в длинной фазе создавал бы ложное ощущение спешки).
	if (isLong) {
		return <span class="call-bar-reconnect-note">{t("call.reconnectingLong")}</span>;
	}
	const seconds = Math.floor(elapsedMs / 1000);
	const mm = String(Math.floor(seconds / 60)).padStart(2, "0");
	const ss = String(seconds % 60).padStart(2, "0");
	return (
		<span class="call-bar-reconnect-stopwatch">
			{mm}:{ss}
		</span>
	);
}

// Постоянный значок «микрофон выключен» (тост с объяснением пропадает за ~5 с).
function MicOffBadge({ call }) {
	const problem = micProblemFor(call, micProblem.value);
	if (!problem) return null;
	const { body } = micUnavailableMessage(problem.role, problem.micError);
	return (
		<span class="call-mic-off row" style={{ "--gap": "var(--space-3xs)", "--align": "center" }} role="note" title={body}>
			<IconMicrophoneSlash aria-hidden="true" />
			<span>{t("call.mic.indicator")}</span>
		</span>
	);
}

export default function CallOverlay() {
	const call = callState.value;
	const connectedAtRef = useRef(null);
	if (call.name === "CONNECTED" && connectedAtRef.current === null) {
		connectedAtRef.current = Date.now();
	}
	if (call.name === "IDLE" || call.name === "ENDED") {
		connectedAtRef.current = null;
	}

	// TZ-recovery-policy.md §6 — метка "с какого момента идёт восстановление"
	// нужна ТОЛЬКО для секундомера в UI; FSM (call-fsm.js) её не хранит по той
	// же причине, что и connectedAtRef выше — временные метки живут в UI, не в
	// автомате (VOICE.md §1.2, "заморожено"). call-runtime.js считает свой
	// собственный reconnectingStartedAt для логики (RESTART_TICK), это
	// НЕЗАВИСИМАЯ копия для отображения — раздельные конкретные требования
	// (§2 логика восстановления vs §6 отображение), совпадение по смыслу, не по коду.
	const reconnectingSinceRef = useRef(null);
	if (call.name === "RECONNECTING" && reconnectingSinceRef.current === null) {
		reconnectingSinceRef.current = Date.now();
	}
	if (call.name !== "RECONNECTING") {
		reconnectingSinceRef.current = null;
	}

	// ENDED — краткая справка. Обычные причины runtime сам возвращает в IDLE
	// через пару секунд (VOICE.md §1.1). no_answer, connect_failed и
	// signal_failed остаются, пока человек не закроет плашку: три секунды
	// читались как «ничего не было» (NAY-129).
	if (call.name === "ENDED") {
		return (
			<div class="call-overlay call-overlay-ended row" style={{ "--gap": "var(--space-s)", "--align": "center" }} role="status" aria-live="polite">
				<IconPhoneHangup class="icon call-ended-icon rigid" aria-hidden="true" />
				<p class="grow">{call.reason ? t("call.endedWithReason", { reason: callEndReasonLabel(call.reason) }) : t("call.ended")}</p>
				<button type="button" class="call-overlay-ended-close rigid" onClick={dismissEndedCall} aria-label={t("common.close")} title={t("common.close")}>
					<IconCross aria-hidden="true" />
				</button>
			</div>
		);
	}

	if (call.name === "IDLE") return null;

	if (call.name === "OUTGOING_RINGING" || call.name === "INCOMING_RINGING") {
		const incoming = call.name === "INCOMING_RINGING";
		return (
			<div
				class="call-overlay call-overlay-ringing stack"
				style={{ "--gap": "var(--space-s)", "--align": "center" }}
				role="dialog"
				aria-modal="true"
				aria-label={incoming ? t("call.incomingAria") : t("call.outgoingAria")}
			>
				<RingtoneAudio />
				{/* Серия правок 5 — карточка вызова: фото с расходящимися кольцами,
				    подпись «входящий/вызываем» над крупным именем, круглые кнопки
				    с трубкой и подписью под ними. */}
				<div class="call-ring-avatar" aria-hidden="true">
					<span class="call-ring-pulse" />
					<span class="call-ring-pulse call-ring-pulse--late" />
					<PeerAvatar pubkey={call.peerPubkey} className="call-overlay-avatar" />
				</div>
				<div class="stack call-ring-text" style={{ "--gap": "var(--space-3xs)", "--align": "center" }}>
					<p class="call-ring-eyebrow">{incoming ? t("call.incomingAria") : t("call.callingLabel")}</p>
					<p class="call-overlay-title">{displayName(call.peerPubkey)}</p>
					<MicOffBadge call={call} />
				</div>
				<div class="call-ring-actions row" style={{ "--gap": "var(--space-xl)", justifyContent: "center" }}>
					{incoming ? (
						<>
							<button type="button" class="call-ring-btn call-ring-btn--reject" onClick={rejectCall}>
								<span class="call-ring-btn__circle"><IconPhoneHangup aria-hidden="true" /></span>
								<span class="call-ring-btn__label">{t("contacts.rejectButton")}</span>
							</button>
							<button type="button" class="call-ring-btn call-ring-btn--accept" onClick={acceptCall}>
								<span class="call-ring-btn__circle"><IconPhoneCall aria-hidden="true" /></span>
								<span class="call-ring-btn__label">{t("contacts.acceptButton")}</span>
							</button>
						</>
					) : (
						<button type="button" class="call-ring-btn call-ring-btn--reject" onClick={hangupCall}>
							<span class="call-ring-btn__circle"><IconPhoneHangup aria-hidden="true" /></span>
							<span class="call-ring-btn__label">{t("contacts.cancelRequestButton")}</span>
						</button>
					)}
				</div>
			</div>
		);
	}

	if (call.name === "CONNECTING") {
		return (
			<div class="call-overlay call-overlay-ringing stack" style={{ "--gap": "var(--space-s)", "--align": "center" }} role="status" aria-live="polite">
				<div class="call-ring-avatar" aria-hidden="true">
					<PeerAvatar pubkey={call.peerPubkey} className="call-overlay-avatar" />
				</div>
				<p class="call-ring-eyebrow">{t("call.connectingTo", { name: displayName(call.peerPubkey) })}</p>
				<MicOffBadge call={call} />
			</div>
		);
	}

	// CONNECTED / RECONNECTING — компактная закреплённая плашка, не мешает
	// остальному интерфейсу (пользователь может листать другие разделы во время звонка).
	const reconnecting = call.name === "RECONNECTING";
	return (
		<div class={`call-bar row${reconnecting ? " call-bar-reconnecting" : ""}`} style={{ "--gap": "var(--space-s)", "--align": "center" }} role="status" aria-live="polite">
			<PeerAvatar pubkey={call.peerPubkey} className="call-bar-avatar" />
			<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
				<strong>{reconnecting ? t("call.reconnectingTitle") : t("call.connectedWith", { name: displayName(call.peerPubkey) })}</strong>
				{reconnecting && reconnectingSinceRef.current && <ReconnectPanel since={reconnectingSinceRef.current} />}
				<MicOffBadge call={call} />
				{!reconnecting && connectedAtRef.current && (
					<span class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
						<CallDuration startedAt={connectedAtRef.current} />
						<Waveform local={localMediaStream.value} remote={remoteMediaStream.value} />
					</span>
				)}
			</div>
			<RemoteAudio stream={remoteMediaStream.value} muted={reconnecting} />
			<button
				type="button"
				class="call-btn-reject call-bar-hangup row"
				style={{ "--align": "center", justifyContent: "center" }}
				onClick={hangupCall}
				aria-label={t("call.hangupAria")}
			>
				<IconPhoneCall />
			</button>
		</div>
	);
}

const CALL_END_REASON_KEYS = {
	no_answer: "call.reason.noAnswer",
	missed: "call.reason.missed",
	rejected: "call.reason.rejected",
	cancelled: "call.reason.cancelled",
	cancelled_by_caller: "call.reason.cancelledByCaller",
	connect_failed: "call.reason.connectFailed",
	signal_failed: "call.reason.signalFailed",
	hangup: "call.reason.hangup",
	remote_hangup: "call.reason.remoteHangup",
	// TZ-recovery-policy.md §1 — "connection_lost" как причина завершения
	// убрана из call-fsm.js: потеря сети сама по себе больше никогда не
	// завершает звонок (только §2.4 safety_cap или §3 peer_gone). Ключ/перевод
	// оставлены — старые записи трассы/логов ссылаются на него, и это чистая
	// текстовая таблица, а не код: удалять нечего исправлять.
	connection_lost: "call.reason.connectionLost",
	peer_gone: "call.reason.peerGone",
	safety_cap: "call.reason.safetyCap",
	mic_unavailable: "call.reason.micUnavailable",
};

function callEndReasonLabel(reason) {
	const detail = callSignalFailureDetail.value;
	if (reason === "signal_failed" && detail) return t("call.reason.signalRejected", { reason: detail });
	return CALL_END_REASON_KEYS[reason] ? t(CALL_END_REASON_KEYS[reason]) : reason;
}
