// Автомат одного сокета relay (docs/fsm.md, «Сокет relay»). Таблица для core/fsm; водит её
// createRelayConnection (relay-pool.js): сокеты, таймеры паузы, пульс, повтор REQ — там.
//
//   idle            сокета ещё не было
//   connecting      сокет создан, ждём open
//   connected       сокет открыт
//   authenticating  идёт NIP-42 AUTH (relay-auth.js)
//   subscribed      подтверждённая подписка (reportSubscribed)
//   dropped         ошибка сокета, ждём его close
//   backoff         сокет закрылся сам; пауза до следующей попытки (computeBackoffDelay)
//   down            сокет закрылся, автопереподключение выключено (эфемерные соединения)
//   closed          закрыт нами (close()); снова открыть — только connect()
//
// Наружу (getState, onStateChange, агрегат пула) состояния видны по-старому: пять имён,
// idle/dropped/backoff/down/closed — это "disconnected" (EXTERNAL_STATE). Подробная фаза —
// getPhase() и getMembers()[i].phase.
//
// Поздние события — ignore, не исключение: таймер AUTH, сработавший после обрыва, или повтор
// AUTH_OK раньше роняли переход (machine.js бросал «No transition defined»).

export const EXTERNAL_STATE = {
	idle: "disconnected",
	connecting: "connecting",
	connected: "connected",
	authenticating: "authenticating",
	subscribed: "subscribed",
	dropped: "disconnected",
	backoff: "disconnected",
	down: "disconnected",
	closed: "disconnected",
};

// Где сокет открыт и через него можно слать (send, пульс, ответ AUTH).
export const OPEN_PHASES = new Set(["connected", "authenticating", "subscribed"]);

const AUTH_EVENTS = ["AUTH_CHALLENGE", "AUTH_OK", "AUTH_FAIL", "TIMEOUT", "SUBSCRIBE_OK"];
// Сокет закрылся сам: дальше пауза и новая попытка — или конец, если переподключение выключено.
const AFTER_CLOSE = [{ target: "backoff", guard: (ctx) => ctx.autoReconnect }, { target: "down" }];

export const RELAY_CONNECTION_MACHINE = {
	id: "relay-connection",
	initial: "idle",
	events: ["CONNECT", "OPEN", "CLOSE", "ERROR", "RETRY", "STOP", ...AUTH_EVENTS],
	// close() — из любого состояния; в closed — ничего (повторный close безвреден).
	on: { STOP: "closed" },
	states: {
		idle: {
			on: { CONNECT: "connecting" },
			ignore: ["OPEN", "CLOSE", "ERROR", "RETRY", ...AUTH_EVENTS],
		},
		connecting: {
			on: { OPEN: "connected", CLOSE: AFTER_CLOSE, ERROR: "dropped" },
			// Второй connect() на живом соединении — ошибка вызывающего (F2), драйвер бросает.
			forbid: ["CONNECT"],
			ignore: ["RETRY", ...AUTH_EVENTS],
		},
		connected: {
			on: { AUTH_CHALLENGE: "authenticating", SUBSCRIBE_OK: "subscribed", CLOSE: AFTER_CLOSE, ERROR: "dropped" },
			forbid: ["CONNECT"],
			ignore: ["OPEN", "RETRY", "AUTH_OK", "AUTH_FAIL", "TIMEOUT"],
		},
		authenticating: {
			on: {
				AUTH_CHALLENGE: "authenticating", // новый challenge заменяет прежний
				AUTH_OK: "connected",
				AUTH_FAIL: "connected", // отказ AUTH не хоронит нерестриктные подписки
				TIMEOUT: "connected",
				CLOSE: AFTER_CLOSE,
				ERROR: "dropped",
			},
			forbid: ["CONNECT"],
			ignore: ["OPEN", "RETRY", "SUBSCRIBE_OK"],
		},
		subscribed: {
			// ERROR из subscribed -> connected (TECH.md: не полный реконнект; close придёт следом).
			on: { AUTH_CHALLENGE: "authenticating", CLOSE: AFTER_CLOSE, ERROR: "connected" },
			forbid: ["CONNECT"],
			ignore: ["OPEN", "RETRY", "AUTH_OK", "AUTH_FAIL", "TIMEOUT", "SUBSCRIBE_OK"],
		},
		dropped: {
			// wake() не ждёт close: старый сокет драйвер закрывает сам перед новым.
			on: { CLOSE: AFTER_CLOSE, CONNECT: "connecting" },
			ignore: ["OPEN", "ERROR", "RETRY", ...AUTH_EVENTS],
		},
		backoff: {
			// RETRY — таймер паузы; CONNECT — wake()/connect() раньше паузы (таймер снимается).
			on: { RETRY: "connecting", CONNECT: "connecting" },
			ignore: ["OPEN", "CLOSE", "ERROR", ...AUTH_EVENTS],
		},
		down: {
			on: { CONNECT: "connecting" },
			ignore: ["OPEN", "CLOSE", "ERROR", "RETRY", ...AUTH_EVENTS],
		},
		closed: {
			on: { CONNECT: "connecting" },
			ignore: ["STOP", "OPEN", "CLOSE", "ERROR", "RETRY", ...AUTH_EVENTS],
		},
	},
};
