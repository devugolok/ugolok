import { useState, useEffect, useRef } from "preact/hooks";
import { createRoom, joinRoom, joinRoomByPassword, MAX_VOICE_PARTICIPANTS } from "../../../domain/rooms/room-session.js";
import { useRoomAudio } from "../../components/room-audio.js";
import { relayStatusInfo } from "../../components/connection-status.jsx";
import IconSend from "../../icons/send.jsx";
import IconPersonAdd from "../../icons/person-add.jsx";
import IconMinimize from "../../icons/minimize.jsx";
import IconLockClosed from "../../icons/lock-closed.jsx";
import IconWarning from "../../icons/warning.jsx";
import IconPlus from "../../icons/plus.jsx";
import IconCopy from "../../icons/copy.jsx";
import IconShare from "../../icons/share.jsx";
import { t, tPlural } from "../../signals/i18n.js";
import { parseInviteText } from "../../../domain/rooms/room-invite.js";
import { pendingInvite } from "../../signals/rooms.js";
import { resolveCallIceServers, getLastTurnStatus } from "../../../domain/settings/bootstrap-endpoints.js";
import { record as traceRecord } from "../../../core/diag/call-trace.js";
import { activeRoomSummary } from "./room-summary.js";
import { roomTraceOptions, bootstrapRelayUrl, encodeInviteLink, randomRoomPassword, avatarTone, initialOf, takePendingInvite } from "./helpers.js";
import RoomPeople from "./room-people.jsx";
import RoomMessages from "./room-messages.jsx";
import VoiceControls from "./voice-controls.jsx";
import EndDialog from "./end-dialog.jsx";
import InviteEntry from "./invite-entry.jsx";
import EntryForm from "./entry-form.jsx";
import { destroyAudioPoolRefs, unlockAudioPool } from "./audio-pool.js";
import { useRoomAutoscroll } from "./use-room-autoscroll.js";

// Quick Connect — комната звонка (ROOMS-SPEC.md). Разбит на папку 2026-10-21:
// helpers.js (чистые функции), room-summary.js (сигнал сводки для сайдбара),
// room-people / room-messages / voice-controls / end-dialog (части экрана комнаты),
// invite-entry / entry-form (экраны входа). Всё состояние и сессия — здесь.
export { activeRoomSummary };

export default function Quick({ onExit, onMinimize }) {
	const [screen, setScreen] = useState("entry"); // "entry" | "in-room"
	// К2 — приглашение из ссылки (signals/rooms.js's pendingInvite): пока оно
	// есть и комнаты нет, вместо экрана с вкладками — "Вас позвали в разговор".
	const [invite, setInvite] = useState(() => takePendingInvite());
	const [entryTab, setEntryTab] = useState("create"); // "create" | "join-link" | "join-password"
	const [nick, setNick] = useState("");
	const [roomName, setRoomName] = useState("");
	const [roomPassword, setRoomPassword] = useState("");
	const [openMode, setOpenMode] = useState(false);
	const [inviteInput, setInviteInput] = useState("");
	const [joinPwName, setJoinPwName] = useState("");
	const [joinPwPassword, setJoinPwPassword] = useState("");
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);

	const [session, setSession] = useState(null);
	const [present, setPresent] = useState([]);
	const [messages, setMessages] = useState([]);
	const [raceOutcome, setRaceOutcome] = useState(null);
	const [inviteLink, setInviteLink] = useState("");
	const [chatText, setChatText] = useState("");
	const [voiceActive, setVoiceActive] = useState(false);
	// Этап 6 — ROOMS-SPEC §7 "Релей отвалился": видно в UI, не только в поведении.
	const [connectionState, setConnectionState] = useState("connected");
	const [voiceBusy, setVoiceBusy] = useState(false);
	const [voiceError, setVoiceError] = useState("");
	const [remoteStreams, setRemoteStreams] = useState(new Map());
	const [turnStatus, setTurnStatus] = useState(null);
	const audioPoolRef = useRef(null);
	const audioCtxRef = useRef(null);
	// Этап 5 — сырой (не клонированный) собственный поток, нужен
	// room-audio.js для audio-graph.js (собственный уровень);
	// mesh-supervisor.js's onLocalStream — единственный источник.
	const [localStream, setLocalStream] = useState(null);
	// Единый источник правды для названия/пароля ТЕКУЩЕЙ комнаты — НЕ производная
	// от roomName/joinPwName через ||-цепочку (найдено живой проверкой: пользователь,
	// сначала создавший комнату, затем в ТОЙ ЖЕ вкладке вошедший в другую комнату
	// по паролю, видел заголовок и reconnect-переподключение старой комнаты —
	// roomName из формы "Создать" не сбрасывался при входе через "По паролю").
	const [activeRoomName, setActiveRoomName] = useState("");
	const [activeRoomPassword, setActiveRoomPassword] = useState("");
	const sessionRef = useRef(null);
	// Автопрокрутка ленты комнаты к новым сообщениям — use-room-autoscroll.js.
	const { messagesScrollRef, resetAutoscroll } = useRoomAutoscroll(messages, screen);
	// Копирование инвайт-ссылки (тот же приём, что profile.jsx's handleCopyNpub) —
	// статус на 2с, затем гаснет сам.
	const [inviteCopyStatus, setInviteCopyStatus] = useState("");
	const [inviteCopyFailed, setInviteCopyFailed] = useState(false);
	const inviteCopyTimerRef = useRef(null);
	const endDialogRef = useRef(null);
	// Макет А2 — свой микрофон (заглушить себя, не разрывая соединений).
	// Хранится здесь и не сбрасывается при переподключении к одному из
	// людей; при каждом входе в голос снова включён (mesh-supervisor.js).
	const [micOn, setMicOn] = useState(true);
	const roomRootRef = useRef(null);
	const { audioBlocked, enableSound } = useRoomAudio({
		localStream,
		remoteStreams,
		selfPubkey: session?.getPubkeyHex() ?? "",
		audioPoolRef,
		audioContext: audioCtxRef.current,
		rootRef: roomRootRef,
	});

	// Ссылка, нажатая, когда "Быстрая связь" уже открыта (hashchange, см.
	// main.jsx). Уже в разговоре — не выдёргиваем из него чужой ссылкой.
	const incomingInvite = pendingInvite.value;
	useEffect(() => {
		if (!incomingInvite) return;
		pendingInvite.value = null;
		if (sessionRef.current) return;
		setInvite(incomingInvite);
		setError("");
	}, [incomingInvite]);

	// Закрытие вкладки — конец, без уборки (ROOMS-SPEC §0); размонтирование
	// экрана внутри SPA — тот же принцип на уровне компонента.
	useEffect(() => {
		return () => {
			sessionRef.current?.close();
			activeRoomSummary.value = null;
			destroyAudioPool();
		};
	}, []);

	// Зеркало для сводки снаружи (см. комментарий у activeRoomSummary выше) —
	// без cleanup на каждый ре-run (present меняется часто, при каждом
	// join/leave) — сброс в null только при размонтировании, эффектом выше.
	useEffect(() => {
		activeRoomSummary.value = session ? { name: activeRoomName, count: present.length } : null;
	}, [session, activeRoomName, present]);

	useEffect(() => {
		return () => clearTimeout(inviteCopyTimerRef.current);
	}, []);

	function attachSession(newSession, invite, name, password) {
		sessionRef.current = newSession;
		setSession(newSession);
		setActiveRoomName(name);
		setActiveRoomPassword(password);
		setInviteLink(invite ?? "");
		setPresent(newSession.getPresent());
		setMessages(newSession.getMessages());
		setRaceOutcome(newSession.getRaceOutcome());
		setConnectionState(newSession.getConnectionState());
		setVoiceActive(false);
		setVoiceError("");
		setRemoteStreams(new Map());
		setLocalStream(null);
		// Сброс автопрокрутки для НОВОЙ комнаты — иначе isFirstLoad (сравнение
		// с lastMessageIdRef) уйдёт в false с самого первого сообщения, а
		// wasNearBottomRef унесёт состояние прежней комнаты (найдено внешним
		// ревью).
		resetAutoscroll();
		setScreen("in-room");
	}

	// stream === null -> ребро закрылось, убрать пира из карты (mesh-supervisor.js
	// шлёт это явно при закрытии — room-audio.js's диффинг-эффект
	// обязан узнать об уходе, чтобы вызвать audioGraph.removeStream).
	function handleRemoteStream(peer, stream) {
		if (!stream) return;
		setRemoteStreams((prev) => {
			const next = new Map(prev);
			next.set(peer, stream);
			return next;
		});
	}

	function handleEdgeClosed(peer) {
		setRemoteStreams((prev) => {
			const next = new Map(prev);
			next.delete(peer);
			return next;
		});
	}

	// Пул тихих <audio> и AudioContext для автовоспроизведения голосов — audio-pool.js.
	const audioRefs = { poolRef: audioPoolRef, ctxRef: audioCtxRef };
	const destroyAudioPool = () => destroyAudioPoolRefs(audioRefs);
	const ensureAudioPoolUnlocked = () => unlockAudioPool(audioRefs, MAX_VOICE_PARTICIPANTS - 1);

	function iceServersForCall(opts) {
		const privateKey = sessionRef.current?.getPrivKey?.();
		return resolveCallIceServers({ ...opts, privateKey }).then((r) => r.iceServers ?? r);
	}

	function handleLocalStream(stream) {
		setLocalStream(stream);
	}

	function handleSessionChange() {
		const s = sessionRef.current;
		if (!s) return;
		setPresent(s.getPresent());
		setMessages(s.getMessages());
		setRaceOutcome(s.getRaceOutcome());
		// isVoiceActive() читается из самой сессии, не только из ответа joinVoice() —
		// И10 самоэвикция (CONTRACTS.md "Rooms — Этап 4" §3) может выключить голос
		// без явного действия пользователя, onChange — единственный способ узнать об этом.
		setVoiceActive(s.isVoiceActive());
		setConnectionState(s.getConnectionState());
		setTurnStatus(getLastTurnStatus());
	}

	// К3 — по умолчанию ничего не надо придумывать: пустое название — "Разговор",
	// пустой пароль — случайный (в режиме ссылки он всё равно едет внутри
	// ссылки, человеку его знать незачем). Только "пускать по названию и
	// паролю" требует обоих — иначе войти по ним было бы невозможно.
	async function handleCreate(e) {
		e.preventDefault();
		setError("");
		if (openMode && (!roomName.trim() || !roomPassword)) {
			setError(t("quick.entry.openModeNeedsBoth"));
			return;
		}
		const name = roomName.trim() || t("quick.entry.defaultRoomName");
		const password = roomPassword || randomRoomPassword();
		setBusy(true);
		try {
			const newSession = await createRoom({
				name,
				password,
				nick: nick || t("quick.anonymousNick"),
				relayUrl: bootstrapRelayUrl(),
				openMode,
				iceServers: iceServersForCall,
				...roomTraceOptions(),
				onChange: handleSessionChange,
				onRemoteStream: handleRemoteStream,
				onEdgeClosed: handleEdgeClosed,
				onLocalStream: handleLocalStream,
			});
			attachSession(newSession, encodeInviteLink(name, password, newSession.getSuffix()), name, password);
		} catch {
			setError(t("quick.errors.createFailed"));
		} finally {
			setBusy(false);
		}
	}

	async function handleJoinLink(e) {
		e.preventDefault();
		setError("");
		const decoded = parseInviteText(inviteInput);
		if (!decoded) {
			setError(t("quick.errors.invalidLink"));
			return;
		}
		await joinByInvite(decoded);
	}

	// К2 — экран "Вас позвали": нажатие "Войти" — заодно тот самый жест
	// пользователя, без которого Safari не даст потом включить звук.
	async function handleAcceptInvite(e) {
		e.preventDefault();
		setError("");
		await joinByInvite(invite);
	}

	async function joinByInvite(decoded) {
		setBusy(true);
		try {
			const newSession = await joinRoom({
				name: decoded.name,
				password: decoded.password,
				suffix: decoded.suffix,
				nick: nick || t("quick.anonymousNick"),
				relayUrl: bootstrapRelayUrl(),
				iceServers: iceServersForCall,
				...roomTraceOptions(),
				onChange: handleSessionChange,
				onRemoteStream: handleRemoteStream,
				onEdgeClosed: handleEdgeClosed,
				onLocalStream: handleLocalStream,
			});
			attachSession(newSession, encodeInviteLink(decoded.name, decoded.password, decoded.suffix), decoded.name, decoded.password);
			setInvite(null);
		} catch {
			setError(t("quick.errors.joinFailed"));
		} finally {
			setBusy(false);
		}
	}

	async function handleJoinPassword(e) {
		e.preventDefault();
		setError("");
		setBusy(true);
		try {
			const newSession = await joinRoomByPassword({
				name: joinPwName,
				password: joinPwPassword,
				nick: nick || t("quick.anonymousNick"),
				relayUrl: bootstrapRelayUrl(),
				iceServers: iceServersForCall,
				...roomTraceOptions(),
				onChange: handleSessionChange,
				onRemoteStream: handleRemoteStream,
				onEdgeClosed: handleEdgeClosed,
				onLocalStream: handleLocalStream,
			});
			attachSession(newSession, encodeInviteLink(joinPwName, joinPwPassword, newSession.getSuffix()), joinPwName, joinPwPassword);
		} catch {
			setError(t("quick.errors.notFound"));
		} finally {
			setBusy(false);
		}
	}

	// И9 (ROOMS-MATH §1.4) — сигнал raceOutcome, не автопереподключение
	// (CONTRACTS.md "Rooms — Этап 3": решение "закрыть и переподключиться" —
	// ответственность UI). Только для create({openMode:true}) — activeRoomName/
	// activeRoomPassword гарантированно те самые поля (getRaceOutcome() всегда
	// null для join-путей), а не форма "Создать", которая могла с тех пор
	// измениться пользователем.
	async function handleReconnectToWinner() {
		if (!raceOutcome) return;
		setBusy(true);
		try {
			sessionRef.current?.close();
			const newSession = await joinRoom({
				name: activeRoomName,
				password: activeRoomPassword,
				suffix: raceOutcome.winningSuffix,
				nick: nick || t("quick.anonymousNick"),
				relayUrl: bootstrapRelayUrl(),
				iceServers: iceServersForCall,
				...roomTraceOptions(),
				onChange: handleSessionChange,
				onRemoteStream: handleRemoteStream,
				onEdgeClosed: handleEdgeClosed,
				onLocalStream: handleLocalStream,
			});
			attachSession(newSession, encodeInviteLink(activeRoomName, activeRoomPassword, raceOutcome.winningSuffix), activeRoomName, activeRoomPassword);
		} catch {
			setError(t("quick.errors.joinFailed"));
			setScreen("entry");
		} finally {
			setBusy(false);
		}
	}

	// Текст не зависит от голоса ни в одном сценарии (ROOMS-SPEC §7) — отказ
	// joinVoice() (микрофон запрещён/голос заполнен/TURN недоступен) оставляет
	// комнату и чат полностью рабочими, только показывает сообщение об ошибке.
	async function handleJoinVoice() {
		// Временная трассировка (владелец, Mac mini, Э3, 2026-09-27) —
		// "Подключиться" не даёт вообще никакой видимой реакции, нужно точно
		// узнать, доходит ли исполнение до каждого шага. Убрать после диагностики.
		traceRecord("room-join-voice", { phase: "handler-entered", hasSession: !!sessionRef.current });
		if (!sessionRef.current) return;
		setVoiceBusy(true);
		setVoiceError("");
		await ensureAudioPoolUnlocked();
		traceRecord("room-join-voice", { phase: "audio-pool-unlocked" });
		try {
			const ice = await resolveCallIceServers();
			setTurnStatus(ice.turn ?? getLastTurnStatus());
			if (ice.turn) {
				traceRecord("turn-status", { status: ice.turn, urlCount: ice.urlCount, tookMs: ice.tookMs });
			}
			traceRecord("room-join-voice", { phase: "before-joinVoice" });
			await sessionRef.current.joinVoice();
			traceRecord("room-join-voice", { phase: "joinVoice-ok" });
			setVoiceActive(true);
			setMicOn(true);
		} catch (err) {
			traceRecord("room-join-voice", { phase: "error", errorName: err?.name, errorMessage: err?.message ?? String(err) });
			const message = err?.message || "";
			if (message.includes("заполнена")) {
				setVoiceError(t("quick.room.voiceFullError"));
			} else if (err?.name === "NotAllowedError" || err?.name === "NotFoundError") {
				setVoiceError(t("quick.room.voiceMicDeniedError"));
			} else {
				setVoiceError(t("quick.room.voiceJoinError"));
			}
		} finally {
			setVoiceBusy(false);
			traceRecord("room-join-voice", { phase: "finally", voiceActive });
		}
	}

	function handleToggleMic() {
		const next = !micOn;
		sessionRef.current?.setMicEnabled(next);
		setMicOn(next);
	}

	function handleLeaveVoice() {
		sessionRef.current?.leaveVoice();
		setVoiceActive(false);
		setMicOn(true);
		setVoiceError("");
		setRemoteStreams(new Map());
		setLocalStream(null);
		destroyAudioPool();
	}

	function handleSendChat(e) {
		e.preventDefault();
		const text = chatText.trim();
		if (!text || !sessionRef.current) return;
		setChatText("");
		sessionRef.current.sendChat(text).catch(() => {});
	}

	async function handleCopyInvite() {
		try {
			await navigator.clipboard.writeText(inviteLink);
			setInviteCopyStatus(t("quick.room.linkCopied"));
			setInviteCopyFailed(false);
		} catch {
			// Ссылка больше не выведена текстом — при отказе буфера обмена
			// показываем её в поле, откуда её можно скопировать руками.
			setInviteCopyStatus(t("quick.room.inviteCopyFailedStatus"));
			setInviteCopyFailed(true);
		}
		clearTimeout(inviteCopyTimerRef.current);
		inviteCopyTimerRef.current = setTimeout(() => setInviteCopyStatus(""), 2000);
	}

	// К5 — на телефоне системное "Поделиться" (СМС, Телеграм, почта) — то,
	// чем человек и так отправляет ссылки; закрыл меню — ничего не делаем,
	// любая другая ошибка — откатываемся на копирование.
	async function handleShareInvite() {
		try {
			await navigator.share({ text: t("quick.room.shareText"), url: inviteLink });
		} catch (e) {
			if (e?.name !== "AbortError") await handleCopyInvite();
		}
	}

	if (screen === "in-room" && session) {
		const selfPubkey = session.getPubkeyHex();
		const canShare = typeof navigator.share === "function";
		const voiceCount = present.filter((p) => p.inVoice).length;
		// Этап 6 — ROOMS-SPEC §7: комната не завязана на синхронизацию истории
		// (нет её вовсе, §5.4), поэтому isSynced=true всегда — "connected"/
		// "subscribed" всегда читается как "ok", не как "синхронизация".
		const relayInfo = relayStatusInfo(connectionState, true);
		const edgeStates = session.getEdgeStates();
		const voiceFree = MAX_VOICE_PARTICIPANTS - voiceCount;
		const alone = present.length <= 1;
		const nickOf = (pubkey) => present.find((p) => p.pubkey === pubkey)?.nick || messages.find((m) => m.pubkey === pubkey)?.nick || t("quick.anonymousNick");
		// Макет А2 — «Вы» первым, дальше по времени входа (present уже
		// отсортирован по joinedAt, presence.js).
		const people = [...present.filter((p) => p.pubkey === selfPubkey), ...present.filter((p) => p.pubkey !== selfPubkey)];
		const peopleText = tPlural("quick.room.peopleCount", present.length);
		const subtitle = alone
			? t("quick.room.subtitleAlone")
			: voiceCount > 0
				? t("quick.room.subtitleWithVoice", { people: peopleText, voice: tPlural("quick.room.inVoiceCount", voiceCount) })
				: peopleText;
		// Плашка одна — первое по важности предупреждение (задание, «Состояния»).
		const notice = voiceActive && audioBlocked
			? { tone: "warn", text: t("quick.room.noticeAudioBlocked"), action: { label: t("quick.room.enableSoundButton"), onClick: enableSound } }
			: raceOutcome
			? { tone: "warn", text: t("quick.room.noticeRace"), action: { label: t("quick.room.noticeRaceAction"), onClick: handleReconnectToWinner } }
			: relayInfo.tone === "bad"
				? { tone: "bad", text: t("quick.room.noticeOffline") }
				: relayInfo.tone !== "ok"
					? { tone: "warn", text: t("quick.room.noticeConnecting") }
					: voiceActive && turnStatus === "unavailable"
						? { tone: "warn", text: t("quick.room.noticeRelayVoice") }
						: voiceError
							? { tone: "bad", text: voiceError }
							: null;

		function handleInvite() {
			if (canShare) handleShareInvite();
			else handleCopyInvite();
		}

		// Пустая комната без переписки — терять нечего, спрашивать незачем.
		function handleEndRequest() {
			if (alone && messages.length === 0) {
				onExit?.();
				return;
			}
			endDialogRef.current?.showModal();
		}

		return (
			<section ref={roomRootRef} class="quick-room stack">
				<header class="quick-room__head rigid">
					<div class="quick-col bar" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
						<div class="quick-room__titles stack grow" style={{ "--align": "stretch" }}>
							<h2 class="quick-room__title truncate">{activeRoomName || t("quick.room.titleFallback")}</h2>
							<p class="t-hint truncate" role={inviteCopyStatus ? "status" : undefined}>
								{inviteCopyStatus || subtitle}
							</p>
						</div>
						<div class="quick-room__actions bar rigid" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
							{inviteLink && (
								<button type="button" class="btn btn--secondary quick-room__invite" onClick={handleInvite} aria-label={t("quick.room.inviteButton")}>
									<IconPersonAdd class="icon rigid" aria-hidden="true" />
									<span>{t("quick.room.inviteButton")}</span>
								</button>
							)}
							{typeof onMinimize === "function" && (
								<button type="button" class="icon-btn quick-room__minimize" onClick={onMinimize} aria-label={t("quick.room.minimizeAria")} title={t("quick.room.minimizeAria")}>
									<IconMinimize class="icon" aria-hidden="true" />
								</button>
							)}
							{typeof onExit === "function" && (
								<button type="button" class="btn btn--danger quick-room__end" onClick={handleEndRequest}>
									{t("quick.room.endButton")}
								</button>
							)}
						</div>
					</div>
					{inviteCopyFailed && (
						<div class="quick-col">
							<input type="text" readonly class="quick-room__link-fallback" value={inviteLink} aria-label={t("quick.entry.linkLabel")} onFocus={(e) => e.currentTarget.select()} />
						</div>
					)}
				</header>

				{!alone && (
					<RoomPeople
						people={people}
						edgeStates={edgeStates}
						selfPubkey={selfPubkey}
						voiceActive={voiceActive}
						micOn={micOn}
						onRetry={(pubkey) => sessionRef.current?.retryVoiceEdge(pubkey)}
					/>
				)}

				{notice && (
					<div class={`quick-room__notice quick-room__notice--${notice.tone} rigid`} role="status">
						<div class="quick-col bar" style={{ "--gap": "var(--space-xs)", "--align": "center" }}>
							<IconWarning class="icon rigid" aria-hidden="true" />
							<p class="grow">{notice.text}</p>
							{notice.action && (
								<button type="button" class={`btn ${notice.tone === "warn" ? "btn--warn" : notice.tone === "info" ? "btn--info" : "btn--secondary"} rigid`} disabled={busy} onClick={notice.action.onClick}>
									{notice.action.label}
								</button>
							)}
						</div>
					</div>
				)}

				<main ref={messagesScrollRef} class="quick-room__feed grow scroller">
					<div class="quick-col stack" style={{ "--align": "stretch" }}>
						<p class="quick-room__ephemeral self-center">
							<IconLockClosed class="icon" aria-hidden="true" />
							<span>
								{t("quick.room.ephemeralShort")}
								<span class="quick-room__ephemeral-more"> {t("quick.room.ephemeralMore")}</span>
							</span>
						</p>
						{alone ? (
							<div class="quick-room__alone stack self-center" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
								<div class="quick-room__alone-avas bar" style={{ "--gap": "var(--space-2xs)", "--align": "center" }} aria-hidden="true">
									<span class="quick-ava" data-tone={avatarTone(selfPubkey)}>
										<span class="quick-ava__letter">{initialOf(nickOf(selfPubkey))}</span>
									</span>
									<span class="quick-ava quick-ava--slot">
										<IconPlus class="icon" />
									</span>
								</div>
								<h3>{t("quick.room.aloneTitle")}</h3>
								<p>{t("quick.room.aloneHint")}</p>
								{inviteLink && (
									<div class="quick-room__alone-actions stack" style={{ "--gap": "var(--space-2xs)", "--align": "stretch" }}>
										{canShare && (
											<button type="button" class="btn btn--primary btn--lg" onClick={handleShareInvite}>
												<IconShare class="icon rigid" aria-hidden="true" />
												{t("quick.room.sendLinkButton")}
											</button>
										)}
										<button type="button" class={canShare ? "btn btn--secondary btn--lg" : "btn btn--primary btn--lg"} onClick={handleCopyInvite}>
											<IconCopy class="icon rigid" aria-hidden="true" />
											{t("quick.room.copyInviteButton")}
										</button>
									</div>
								)}
							</div>
						) : (
							messages.length === 0 && <p class="quick-room__empty self-center">{t("quick.room.emptyChat")}</p>
						)}
						<RoomMessages messages={messages} selfPubkey={selfPubkey} />
					</div>
				</main>

				<footer class="quick-room__dock rigid">
					<div class="quick-col bar quick-room__dock-row" style={{ "--gap": "var(--space-xs)", "--align": "end" }}>
						<form class="quick-input bar grow" style={{ "--gap": "var(--space-2xs)", "--align": "end" }} onSubmit={handleSendChat}>
							<textarea
								class="grow"
								rows={1}
								value={chatText}
								onInput={(e) => setChatText(e.currentTarget.value)}
								onKeyDown={(e) => {
									// Enter отправляет, Shift+Enter — перевод строки. isComposing —
									// защита от IME: во время набора через предиктивный ввод/составные
									// раскладки Enter подтверждает вариант, а не завершает сообщение.
									if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
										e.preventDefault();
										handleSendChat(e);
									}
								}}
								placeholder={t("quick.room.chatPlaceholder")}
								aria-label={t("quick.room.chatPlaceholder")}
							/>
							<button type="submit" class="icon-btn icon-btn--accent rigid" disabled={chatText.trim().length === 0} aria-label={t("quick.room.sendButton")}>
								<IconSend class="icon" aria-hidden="true" />
							</button>
						</form>
						<VoiceControls
							voiceActive={voiceActive}
							micOn={micOn}
							voiceBusy={voiceBusy}
							voiceFree={voiceFree}
							onToggleMic={handleToggleMic}
							onLeaveVoice={handleLeaveVoice}
							onJoinVoice={handleJoinVoice}
						/>
					</div>
				</footer>

				<EndDialog dialogRef={endDialogRef} onExit={onExit} />

			</section>
		);
	}

	// К2 — пришёл по ссылке: ни вкладок, ни полей комнаты, только имя
	// (необязательно) и одна кнопка. "Не сейчас" — туда, откуда открыли
	// (главная/приложение), а не на экран создания комнаты.
	if (invite) {
		return (
			<InviteEntry
				invite={invite}
				nick={nick}
				setNick={setNick}
				error={error}
				busy={busy}
				onSubmit={handleAcceptInvite}
				onNotNow={() => {
					setInvite(null);
					setError("");
					onExit?.();
				}}
			/>
		);
	}

	function switchEntry(mode) {
		setError("");
		setEntryTab(mode);
	}

	return (
		<EntryForm
			entryTab={entryTab}
			switchEntry={switchEntry}
			nick={nick}
			setNick={setNick}
			error={error}
			busy={busy}
			roomName={roomName}
			setRoomName={setRoomName}
			roomPassword={roomPassword}
			setRoomPassword={setRoomPassword}
			openMode={openMode}
			setOpenMode={setOpenMode}
			inviteInput={inviteInput}
			setInviteInput={setInviteInput}
			joinPwName={joinPwName}
			setJoinPwName={setJoinPwName}
			joinPwPassword={joinPwPassword}
			setJoinPwPassword={setJoinPwPassword}
			onCreate={handleCreate}
			onJoinLink={handleJoinLink}
			onJoinPassword={handleJoinPassword}
		/>
	);
}
