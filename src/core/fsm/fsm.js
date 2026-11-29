// Маленький движок конечных автоматов (docs/fsm.md). Без зависимостей, кроме @preact/signals.
// Автомат описывается таблицей — обычным объектом, который можно проверить тестом (check.js):
//
//   {
//     id: "relay",
//     initial: "disconnected",
//     final: ["done"],                       // состояния, из которых можно не выходить
//     on: { STOP: "disconnected" },          // общие переходы для всех состояний
//     states: {
//       disconnected: { on: { START: "connecting" }, ignore: ["STALE"] },
//       connecting: {
//         on: { UP: { target: "connected", guard: (ctx, p) => …, action: (ctx, p) => … } },
//         forbid: ["SEND"],                  // этого не должно случаться вовсе
//         entry: (ctx, p) => …, exit: (ctx, p) => …,
//       },
//     },
//   }
//
// Значение перехода: имя цели | { target, guard, action } | массив таких — берётся первый,
// чей guard пропустил. target можно опустить: тогда состояние не меняется (переход «на месте»,
// без exit/entry). Если ни один guard не пропустил — событие проигнорировано (и записано в журнал).
// ignore — событие известно и здесь ничего не делает; forbid — событие здесь — ошибка логики
// (в strict-режиме бросает, иначе предупреждение). Событие, которого нет ни в on, ни в ignore,
// ни в forbid, — как forbid. check.js следит, чтобы таких «забытых» событий не было.
import { signal } from "@preact/signals";

// Порядок: переход состояния → ignore/forbid состояния → общий переход (def.on). Так состояние
// может «выключить» общий переход у себя (например, final-состояние игнорирует всё).
function candidatesOf(def, state, event) {
	const s = def.states[state];
	const own = s?.on?.[event];
	if (own === undefined && (s?.ignore?.includes(event) || s?.forbid?.includes(event))) return null;
	const raw = own !== undefined ? own : def.on?.[event];
	if (raw === undefined) return null;
	const list = Array.isArray(raw) ? raw : [raw];
	return list.map((c) => (typeof c === "string" ? { target: c } : c));
}

// Чистый шаг: какое состояние будет после события и какой переход сработал. Без побочных эффектов
// (guard вызывается, action — нет). kind: "transition" | "ignored" | "forbidden".
export function step(def, state, event, payload, ctx) {
	const cands = candidatesOf(def, state, event);
	if (cands) {
		for (const c of cands) {
			if (!c.guard || c.guard(ctx, payload)) return { kind: "transition", from: state, to: c.target ?? state, internal: c.target === undefined || c.target === state, candidate: c };
		}
		return { kind: "ignored", from: state, to: state, reason: "guard" };
	}
	const s = def.states[state];
	if (s?.ignore?.includes(event) || def.ignore?.includes(event)) return { kind: "ignored", from: state, to: state, reason: "ignore" };
	return { kind: "forbidden", from: state, to: state, reason: s?.forbid?.includes(event) || def.forbid?.includes(event) ? "forbid" : "unknown" };
}

export function createMachine(def, { context = {}, strict = false, logSize = 0, onTransition, onForbidden } = {}) {
	if (!def.states[def.initial]) throw new Error(`fsm ${def.id ?? ""}: нет начального состояния "${def.initial}"`);
	const state = signal(def.initial);
	const log = [];
	let busy = false;
	const queue = [];

	function record(entry) {
		if (logSize <= 0) return;
		log.push(entry);
		if (log.length > logSize) log.shift();
	}

	function run(event, payload) {
		const from = state.peek();
		const r = step(def, from, event, payload, context);
		record({ at: Date.now(), event, from, to: r.to, kind: r.kind, reason: r.reason });
		if (r.kind === "forbidden") {
			const msg = `fsm ${def.id ?? ""}: событие ${event} в состоянии ${from} ${r.reason === "forbid" ? "запрещено" : "не описано"}`;
			if (strict) throw new Error(msg);
			if (onForbidden) onForbidden(msg, r);
			else console.warn(msg);
			return r;
		}
		if (r.kind === "ignored") return r;
		if (!r.internal) def.states[from].exit?.(context, payload, api);
		r.candidate.action?.(context, payload, api);
		if (!r.internal) {
			state.value = r.to;
			def.states[r.to].entry?.(context, payload, api);
		}
		onTransition?.(r, event, payload);
		return r;
	}

	// send из action/entry/onTransition не вкладывается в текущий переход, а выполняется после него —
	// порядок событий сохраняется, состояние в момент обработки всегда согласовано.
	function send(event, payload) {
		if (busy) {
			queue.push([event, payload]);
			return { kind: "queued", from: state.peek(), to: state.peek() };
		}
		busy = true;
		try {
			const r = run(event, payload);
			while (queue.length) {
				const [e, p] = queue.shift();
				run(e, p);
			}
			return r;
		} finally {
			busy = false;
			queue.length = 0;
		}
	}

	const api = {
		id: def.id,
		def,
		state,
		context,
		get current() {
			return state.peek();
		},
		is: (...names) => names.includes(state.peek()),
		can: (event, payload) => step(def, state.peek(), event, payload, context).kind === "transition",
		send,
		history: () => log.slice(),
	};
	return api;
}
