// Автомат связи с relay на уровне сеанса (docs/fsm.md). Сам пул (core/transport/relay-pool.js)
// по-прежнему переподключается сам, с паузами; здесь — что это значит для сеанса:
//   disconnected  пула нет (до входа, после выхода)
//   switching     старый пул снят (смена relay, повторный вход), новый ещё не подключён
//   connecting    новый пул дозванивается в первый раз
//   connected     пул на связи (в т.ч. authenticating/subscribed)
//   reconnecting  пул был на связи и потерял её; сам дозванивается с паузами
// Ошибка 47c645f (позднее закрытие старого пула сбивало состояние нового сеанса) здесь
// невозможна по устройству: событие пула, который уже не текущий, приходит как STALE, а
// STALE во всех состояниях — ignore (это проверяет check.js). Сигнал connState пишет только
// этот автомат (событие POOL текущего пула и сброс STOP/SWITCH).
const UP = new Set(["connected", "subscribed", "authenticating"]);
const isUp = (_c, p) => UP.has(p.state);
const isDown = (_c, p) => p.state === "disconnected";
const isDialing = (_c, p) => p.state === "connecting";

// Каждое событие текущего пула: подробное состояние — наверх (connState и решения надзирателя).
const report = (ctx, p) => ctx.onPoolState?.(p.state);
const attach = (ctx, p) => {
	ctx.pool = p.pool;
	ctx.onPoolState = p.onPoolState ?? null;
};
const detach = (ctx) => {
	ctx.pool = null;
	ctx.onPoolState = null;
	ctx.onReset?.();
};

export const RELAY_LINK_MACHINE = {
	id: "relay-link",
	initial: "disconnected",
	on: {
		ATTACH: { target: "connecting", action: attach },
		STOP: { target: "disconnected", action: detach },
		SWITCH: { target: "switching", action: detach },
	},
	ignore: ["STALE"],
	states: {
		// Пула нет — событие POOL прийти не может (любое событие пула здесь — STALE).
		disconnected: { forbid: ["POOL"] },
		switching: { forbid: ["POOL"] },
		connecting: {
			on: {
				POOL: [
					{ target: "connected", guard: isUp, action: report },
					{ target: "reconnecting", guard: isDown, action: report },
					{ action: report },
				],
			},
		},
		connected: {
			on: {
				POOL: [
					{ target: "reconnecting", guard: (c, p) => isDown(c, p) || isDialing(c, p), action: report },
					{ action: report },
				],
			},
		},
		reconnecting: {
			on: {
				POOL: [{ target: "connected", guard: isUp, action: report }, { action: report }],
			},
		},
	},
};

// Слушатель onStateChange пула: событие текущего пула — POOL, любого другого — STALE.
export function poolEvent(machine, pool, state) {
	return machine.send(machine.context.pool === pool ? "POOL" : "STALE", { state });
}
