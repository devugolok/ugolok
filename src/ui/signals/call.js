import { signal } from "@preact/signals";
import { createCallRuntime } from "../../domain/calls/call-runtime.js";
import { resolveCallIceServers, getCachedTurnCredsExpiry, setTurnAuthKey } from "../../domain/settings/bootstrap-endpoints.js";
import { loadUiSettings } from "../../domain/settings/ui-settings.js";
import { notifyAndLog } from "../../domain/notifications/journal.js";
import { navigateFromNotification } from "./notification-nav.js";
import { profiles } from "./contacts.js";
import { t } from "./i18n.js";
import { pushToast } from "./toasts.js";
// TZ-diag-trace.md — только UI-слой имеет право импортировать трассировщик
// напрямую (§0.3). call.js — не домен, здесь это разрешено и уместно: именно
// здесь единственное место, где 1:1-звонок конфигурируется на весь сеанс.
import { isTraceEnabled, record as traceRecord } from "../../core/diag/call-trace.js";
import { armAutoAnswer, consumeAutoAnswer, clearAutoAnswer, autoAnswerDeadline, AUTO_ANSWER_WINDOW_MS } from "../../domain/auth/call-unlock.js";
import { getPlatform } from "../../platform/index.js";

// Этап 48, п.6 — реактивный мост между call-runtime.js (UI-агностичный imperative
// shell) и Preact-компонентами. callState — ПОЛНЫЙ снимок FSM-состояния (не только
// имя — persistent-оверлей показывает peerPubkey/reason и т.п.), обновляется через
// onStateChange (EMIT), который call-runtime.js вызывает СРАЗУ после того, как сам
// применил переход — runtime.getState() в этот момент уже возвращает НОВОЕ состояние.
export const callState = signal({ name: "IDLE", role: null, sessionId: null, peerPubkey: null, polite: null, restartCount: 0, reason: null });
// Текст OK:false острова (blocked / event too large). Пусто — общая фраза «сигнал не дошёл».
export const callSignalFailureDetail = signal("");
export const localMediaStream = signal(null);
export const remoteMediaStream = signal(null);
// Микрофон не открылся в текущем звонке: тост пропадает через ~5 с, а звонок идёт
// дальше — в интерфейсе звонка остаётся маленький постоянный значок (живой тест
// 2026-10-21). { role, micError, sessionId } | null; сбрасывается в IDLE и при новом звонке.
export const micProblem = signal(null);

// Показывать ли значок для этого снимка звонка (чистая функция — для тестов).
export function micProblemFor(call, problem) {
	if (!problem || !call || call.name === "IDLE" || call.name === "ENDED") return null;
	if (problem.sessionId && call.sessionId && problem.sessionId !== call.sessionId) return null;
	return problem;
}

// Конец звонка — потоки звонка обнуляются: раньше localMediaStream/remoteMediaStream держали
// остановленные потоки прошлого звонка до следующего (индикатор громкости и <audio> цеплялись бы
// к мёртвым трекам). Вызывается на каждой смене состояния звонка.
export function resetCallStreamsOnEnd(stateName) {
	if (stateName !== "IDLE" && stateName !== "ENDED") return;
	localMediaStream.value = null;
	remoteMediaStream.value = null;
}

let runtime = null;
let myPubkeyRef = null;
let dbKeyRef = null;
let pendingNativeCommand = null;
let screenBridgeInstalled = false;

function callScreenTitle(pubkey) {
	if (!pubkey) return "";
	const name = profiles.value[pubkey]?.name?.trim();
	return name || "";
}

function notifyCallScreen(phase, pubkey) {
	const title = callScreenTitle(pubkey);
	Promise.resolve(getPlatform().push.notifyCallUi?.({ phase, title })).catch(() => {});
}

// Отказ или завершение, пока runtime ещё нет: окно автоответа гаснет сразу,
// команда исполнится один раз, когда звонок сконфигурирован.
export function rememberNativeCallCommand(command) {
	if (command !== "reject" && command !== "hangup") return;
	clearAutoAnswer();
	pendingNativeCommand = command;
}

function applyPendingNativeCommand() {
	const command = pendingNativeCommand;
	if (!command || !runtime) return;
	pendingNativeCommand = null;
	if (command === "reject") runtime.reject();
	else runtime.hangup();
}

function installCallScreenBridge() {
	if (screenBridgeInstalled) return;
	screenBridgeInstalled = true;
	const push = getPlatform().push;
	push.onCallAccept?.(() => {
		import("./auth.js")
			.then(({ currentUser }) => {
				if (!currentUser.value) return;
				armIncomingAutoAnswer();
			})
			.catch(() => {});
	});
	push.onCallCommand?.((data) => {
		rememberNativeCallCommand(data?.command);
		applyPendingNativeCommand();
	});
}

function usernameFor(pubkeyHex) {
	const name = profiles.value[pubkeyHex]?.name?.trim();
	return name || `${pubkeyHex.slice(0, 8)}…`;
}

// Этап 48, п.7 — входящий звонок принудительно "sound" (notifier.js — тот же
// принцип, что moderation/бан), best-effort (сбой не должен ронять сам звонок).
async function notifyIncomingCall(peerPubkey) {
	try {
		const settings = await loadUiSettings(myPubkeyRef, dbKeyRef);
		const navTarget = { screen: "messages", contactPubkey: peerPubkey };
		const titleKey = "journal.incomingCallTitle";
		const titleParams = { username: usernameFor(peerPubkey) };
		await notifyAndLog(myPubkeyRef, dbKeyRef, settings, "calls", null, {
			title: t(titleKey, titleParams),
			body: "",
			titleKey,
			titleParams,
			navTarget,
			onClick: () => navigateFromNotification(navTarget),
		});
	} catch {
		// нет настроек/сети — звонок всё равно виден через CallOverlay, уведомление необязательно
	}
}

// Вызывается ОДИН раз из transport.js's connect() — тот же принцип, что
// configureDefaultBackend в app.jsx (этап 47): доменный/оркестрационный слой не
// знает о конкретном моменте входа в аккаунт, UI-обвязка подключает его сама.
export function configureCallRuntime({ myPubkey, privKey, publish, dbKey, getRelayState }) {
	setTurnAuthKey(privKey);
	myPubkeyRef = myPubkey;
	dbKeyRef = dbKey;
	// Запись звонка включается тумблером уже после входа (NAY-75: кнопка
	// «скачать» оставалась серой, файл пустой). Раньше флаг читался один раз
	// здесь, и включение в диагностике не попадало в уже созданный runtime.
	// record() сам молчит, пока флаг выключен. Хуки PeerConnection ставятся
	// в момент звонка, если к этому моменту запись включена.
	runtime = createCallRuntime({
		myPubkey,
		privKey,
		publish,
		// Этап 6 (TZ-cicd-hardening) — функция, не массив: media-controller.js
		// дожидается её ПЕРЕД каждым новым RTCPeerConnection (свежие TURN-креды
		// на весь звонок, не заморожены на момент configureCallRuntime()).
		iceServers: async (opts) => {
			const resolved = await resolveCallIceServers(opts);
			return resolved.iceServers ?? resolved;
		},
		onTrace: traceRecord,
		traceEnabled: isTraceEnabled,
		getRelayState,
		getIceCredsExpiryMs: getCachedTurnCredsExpiry,
		onSignalRejected: (reason) => {
			callSignalFailureDetail.value = String(reason || "").slice(0, 180);
		},
		onStateChange: (stateName) => {
			const snapshot = runtime.getState();
			callState.value = snapshot;
			resetCallStreamsOnEnd(stateName);
			if (stateName === "OUTGOING_RINGING" || stateName === "INCOMING_RINGING" || stateName === "IDLE") {
				callSignalFailureDetail.value = "";
			}
			if (stateName === "IDLE" || (micProblem.value && !micProblemFor(snapshot, micProblem.value) && stateName !== "ENDED")) micProblem.value = null;
			if (stateName === "INCOMING_RINGING" && consumeAutoAnswer(Date.now())) {
				notifyCallScreen("connecting", snapshot.peerPubkey);
				runtime.accept();
				return;
			}
			if (stateName === "INCOMING_RINGING") {
				notifyIncomingCall(snapshot.peerPubkey);
				notifyCallScreen("ringing", snapshot.peerPubkey);
			}
			if (stateName === "CONNECTING") notifyCallScreen("connecting", snapshot.peerPubkey);
			if (stateName === "CONNECTED") notifyCallScreen("in-call", snapshot.peerPubkey);
			if (stateName === "ENDED") notifyCallScreen("ended", snapshot.peerPubkey);
			// Системный рингтон живёт в уведомлении. Снимаем его, когда гудок
			// кончился: трубку взяли, разговор идёт или звонок завершён.
			// Пока только звонит — уведомление не трогаем (NAY-75).
			if (stateName === "CONNECTING" || stateName === "CONNECTED" || stateName === "ENDED") {
				Promise.resolve(getPlatform().push.dismissIncomingCall?.()).catch(() => {});
			}
			if (stateName === "ENDED") {
				Promise.resolve(getPlatform().callVault.setOverLockScreen(false)).catch(() => {});
			}
		},
		onMicUnavailable: ({ role, micError }) => notifyMicUnavailable(role, micError),
		onLocalStream: (stream) => {
			localMediaStream.value = stream;
		},
		onRemoteStream: (stream) => {
			remoteMediaStream.value = stream;
		},
	});
	installCallScreenBridge();
	applyPendingNativeCommand();
}

const MIC_ERROR_KEYS = {
	denied: "call.mic.denied",
	no_device: "call.mic.noDevice",
	busy: "call.mic.busy",
	unknown: "call.mic.unknown",
};

// Без микрофона звонок не должен тихо ломаться. Звонящему — почему не
// позвонили и что проверить; принявшему — что его не слышно.
export function micUnavailableMessage(role, micError) {
	return {
		title: t("call.mic.title"),
		body: role === "caller" ? t(MIC_ERROR_KEYS[micError] ?? MIC_ERROR_KEYS.unknown) : t("call.mic.listenOnly"),
	};
}

function notifyMicUnavailable(role, micError) {
	micProblem.value = { role, micError: micError ?? "unknown", sessionId: runtime?.getState?.()?.sessionId ?? null };
	pushToast(micUnavailableMessage(role, micError));
}

export function placeCall(peerPubkey) {
	runtime?.placeCall(peerPubkey);
}
export function acceptCall() {
	runtime?.accept();
}
export function rejectCall() {
	runtime?.reject();
}
export function hangupCall() {
	runtime?.hangup();
}
export function dismissEndedCall() {
	runtime?.dismissEnded();
}

// Холодный старт с уведомления: палец уже открыл ключ. Первый входящий
// гудок в ближайшие секунды снимаем сами. Если гудка нет, экран блокировки
// снова закрывает приложение.
export function armIncomingAutoAnswer(now = Date.now()) {
	armAutoAnswer(now);
	// Палец на «Принять» может прийти, когда гудок уже идёт: onStateChange
	// это окно больше не увидит. Холодный старт сюда не попадает — runtime
	// ещё нет, флаг дождётся первого INCOMING_RINGING.
	if (runtime && callState.value?.name === "INCOMING_RINGING" && consumeAutoAnswer(now)) {
		runtime.accept();
	}
	const until = now + AUTO_ANSWER_WINDOW_MS;
	Promise.resolve(getPlatform().callVault.setOverLockScreen(true)).catch(() => {});
	const timer = setTimeout(() => {
		// Более позднее снятие трубки двигает срок. Пока идёт разговор,
		// флаг экрана снимет переход в ENDED.
		if (autoAnswerDeadline() > until) return;
		if (callState.value.name !== "IDLE") return;
		clearAutoAnswer();
		Promise.resolve(getPlatform().push.notifyCallUi?.({ phase: "ended", title: "" })).catch(() => {});
		Promise.resolve(getPlatform().callVault.setOverLockScreen(false)).catch(() => {});
	}, AUTO_ANSWER_WINDOW_MS + 50);
	if (typeof timer?.unref === "function") timer.unref();
}

// Вызывается transport.js на каждое входящее kind 20075 (сигналинг звонка).
export function handleIncomingCallSignal(event) {
	runtime?.handleIncomingSignal(event);
}
