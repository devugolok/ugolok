// Надзиратель автоматов транспорта (docs/fsm.md): три маленьких параллельных автомата вместо
// одного большого и решения, которые из них следуют.
//   relayLink  — связь с relay на уровне сеанса (machines/relay-link.js)
//   login      — фаза входа (connectSession.machine, ../connect-session.js)
//   outbox     — проталкивание исходящей очереди (machines/outbox.js)
// Решения по событию текущего пула (раньше — обработчик onStateChange в connect()):
//   любое состояние  → connState (экраны) и запись в журнал доставки;
//   "disconnected"   → висящие publish отклоняются сразу, не ждут своих 15 с;
//   "connected"      → очередь проталкивается (LINK_UP), прерванный вход продолжается.
// transportStatus — сводный статус из трёх автоматов (диагностика; экраны пока читают connState).
// Нижний слой транспорта: не импортирует ни отделы routes/*, ни session.js/login-sequence.js.
import { computed, effect } from "@preact/signals";
import { createMachine } from "../../../core/fsm/fsm.js";
import { logInfo, logWarn } from "../../../core/diag/boot-log.js";
import { journalTransitions, recordState } from "../../../core/diag/state-journal.js";
import { record as traceDelivery } from "../../../core/diag/delivery-trace.js";
import { RELAY_LINK_MACHINE, poolEvent } from "./machines/relay-link.js";
import { OUTBOX_MACHINE } from "./machines/outbox.js";
import { connState, synced, connectSession } from "./session-state.js";
import { drainOutboxSafely, getPublisher, publish } from "./outbox-bridge.js";

// Последнее закрытие сокета среди реле пула (за последние 30 с) — объяснение для журнала состояний.
export function recentClose(pool, now = Date.now()) {
	let best = null;
	for (const m of pool?.getMembers?.() ?? []) {
		const c = m.lastClose;
		if (c && now - c.at <= 30_000 && (!best || c.at > best.at)) best = c;
	}
	return best ? { code: best.code, reason: best.reason } : null;
}

export const relayLink = createMachine(RELAY_LINK_MACHINE, {
	context: { pool: null, onPoolState: null, onReset: () => (connState.value = "disconnected") },
	logSize: 50,
	onTransition: journalTransitions("relay", { detail: (r) => (r.to === "reconnecting" ? recentClose(relayLink.context.pool) : null) }),
});

const outboxCtx = {
	gen: 0,
	dbKey: null,
	canSend: () => relayLink.current === "connected" && !!getPublisher(),
	hasPublisher: () => !!getPublisher(),
	drain: () => drainOutboxSafely(publish, outboxCtx.dbKey),
};
export const outbox = createMachine(OUTBOX_MACHINE, { context: outboxCtx, logSize: 50, onTransition: journalTransitions("outbox") });

function onPoolState(s, { pubkeyHex, retryLoginNow }) {
	connState.value = s;
	traceDelivery("relay.state", { state: s });
	// Обработчик получает только агрегированное состояние пула, а не url конкретного реле
	// (см. relay-pool.js) — поимённое состояние экран диагностики берёт из getRelayMembers().
	if (s === "connected") logInfo("реле: соединение установлено", { key: "bootLog.relayConnected" });
	if (s === "disconnected") {
		logWarn("реле: связь потеряна", { key: "bootLog.relayLost" });
		// Этап 2 (MESSAGE-DELIVERY-TZ.md, З2.2) — соединение подтверждённо мертво (WS-уровень,
		// не просто "молчит") — все висящие publish() отклоняются немедленно. Издателя может ещё
		// не быть на самом первом переходе.
		getPublisher()?.rejectAll("disconnected", "реле: связь потеряна");
	}
	// Пул сам переподключился после обрыва: издатель пережил обрыв — протолкнуть очередь.
	// На самом первом "connected" издателя ещё нет — вход протолкнёт её сам после его создания.
	if (s === "connected" && getPublisher()) outbox.send("LINK_UP");
	// Вход упал (relay молчал 8 с / обрыв посреди шагов), а пул сам дозвонился — довести вход
	// сейчас, не ждать паузы повтора. Вне колбэка пула: повторный вход начинается с teardown(),
	// который закрывает этот же пул.
	if (s === "connected" && connectSession.decide("LINK_UP", pubkeyHex) === "login") setTimeout(() => retryLoginNow(), 0);
}

// Сценарий входа: пул создан и становится текущим.
export function attachRelayPool(pool, { pubkeyHex, dbKey, retryLoginNow }) {
	outboxCtx.dbKey = dbKey;
	relayLink.send("ATTACH", { pool, onPoolState: (s) => onPoolState(s, { pubkeyHex, retryLoginNow }) });
}

// Слушатель onStateChange пула: событие пула, который уже не текущий, автомат игнорирует.
export function relayPoolEvent(pool, state) {
	poolEvent(relayLink, pool, state);
}

// teardown: "switch" — пул снимается, чтобы встал новый (смена relay, повторный вход); иначе — выход.
export function resetTransportMachines(reason) {
	relayLink.send(reason === "switch" ? "SWITCH" : "STOP");
	outbox.send("STOP");
}

// Протолкнуть очередь: сразу после входа, по таймеру, по «связь вернулась». Без связи — ждём её.
export function requestOutboxDrain() {
	outbox.send("DRAIN");
}

// Сводный статус транспорта из трёх автоматов (чистая функция — тестируется таблицей).
export function deriveTransportStatus({ relay, login, outbox: out, synced: isSynced }) {
	if (relay === "switching") return "switching";
	if (relay === "disconnected") return "offline";
	if (relay === "connecting") return "connecting";
	if (relay === "reconnecting") return "reconnecting";
	if (login === "logging-in") return "logging-in";
	if (login === "login-interrupted") return "login-interrupted";
	if (login !== "ready") return "connecting";
	if (!isSynced) return "syncing";
	if (out === "sending") return "sending";
	return "online";
}

export const transportStatus = computed(() =>
	deriveTransportStatus({ relay: relayLink.state.value, login: connectSession.machine.state.value, outbox: outbox.state.value, synced: synced.value }),
);

// Смена сводного статуса — тоже запись журнала состояний («Итог»). Эффект один на всё приложение,
// живёт вместе с модулем (как сами автоматы), поэтому снимать его некому и незачем.
// «На связи, отправляем очередь» для журнала — то же «на связи»: отправку пишет автомат очереди,
// а пара «на связи → на связи, отправляем очередь → на связи» была пустым шумом.
export const journalStatus = (status) => (status === "sending" ? "online" : status);
let lastStatus = journalStatus(transportStatus.peek());
effect(() => {
	const next = journalStatus(transportStatus.value);
	if (next !== lastStatus) recordState({ source: "status", from: lastStatus, to: next });
	lastStatus = next;
});

// Для диагностики: состояния и последние переходы трёх автоматов.
export function getTransportMachines() {
	return {
		status: transportStatus.peek(),
		relay: { state: relayLink.current, history: relayLink.history() },
		login: { state: connectSession.machine.current, history: connectSession.machine.history() },
		outbox: { state: outbox.current, history: outbox.history() },
	};
}
