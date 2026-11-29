// Чистая логика индикатора сервиса (services-status-panel.jsx) — автомат (core/fsm, docs/fsm.md):
// «недоступен» только после failThreshold провалов подряд; одиночный провал оставляет прежний
// статус (ok / «проверка…») и просит быстрый перепроверочный опрос. Живой случай 2026-10-20:
// Blossom на секунду краснел сразу после пришедшего видео — проба стояла за мегабайтами.
// Relay с открытым сокетом и идущими кадрами (alive) не краснеет; во время живой передачи или
// звонка проба поверх уже «ok» сервиса не запускается (событие BUSY в состоянии ok — ignore).
import { step } from "../../core/fsm/fsm.js";

export const DEFAULT_FAIL_THRESHOLD = 2;
export const RECHECK_AFTER_FAIL_MS = 8_000;

const reset = (ctx) => {
	ctx.ms = null;
	ctx.fails = 0;
};
const answered = (ctx, p) => {
	ctx.ms = p.ms;
	ctx.fails = 0;
};
// Провал при живом сокете — узкий канал, а не сервис: статус ok, задержка прежняя, если была.
const aliveFail = { target: "ok", guard: (_c, p) => p.alive, action: (ctx, p) => ((ctx.ms = p.from === "ok" ? ctx.ms : null), (ctx.fails = 0)) };
const thresholdFail = { target: "bad", guard: (ctx, p) => ctx.fails + 1 >= p.failThreshold, action: (ctx) => ((ctx.ms = null), (ctx.fails += 1)) };
const countFail = { action: (ctx) => (ctx.fails += 1) };
const FAIL = [aliveFail, thresholdFail, countFail];
// BUSY — «пора пробовать, но идёт передача»: переход на месте — проба идёт; ignore — пропуск.
const probeAnyway = { action: () => {} };

export const HEALTH_MACHINE = {
	id: "service-health",
	initial: "checking",
	on: { PENDING: { target: "checking", action: reset }, OK: { target: "ok", action: answered }, FAIL },
	states: {
		checking: { on: { BUSY: probeAnyway } },
		ok: { ignore: ["BUSY"] },
		bad: { on: { BUSY: probeAnyway } },
	},
};

export function initialHealthState() {
	return { status: "checking", ms: null, fails: 0 };
}

function apply(prev, event, payload) {
	const base = prev ?? initialHealthState();
	const ctx = { ms: base.ms, fails: base.fails ?? 0 };
	const r = step(HEALTH_MACHINE, base.status, event, { ...payload, from: base.status }, ctx);
	if (r.kind !== "transition") return base;
	r.candidate.action?.(ctx, { ...payload, from: base.status });
	return { status: r.to, ms: ctx.ms, fails: ctx.fails };
}

// result: { ok, ms } | { pending: true } | null (исключение пробы)
// alive — есть независимое доказательство, что сервис работает (у relay: основной
// сокет открыт и кадры идут). Тогда провал пробы — это узкий канал, а не сервис.
export function applyProbeResult(prev, result, { failThreshold = DEFAULT_FAIL_THRESHOLD, alive = false } = {}) {
	if (result?.pending) return apply(prev, "PENDING", {});
	if (result?.ok) return apply(prev, "OK", { ms: result.ms });
	return apply(prev, "FAIL", { alive, failThreshold });
}

// Нужна ли быстрая перепроверка (не ждать POLL_MS): был провал, но порог ещё не набран.
export function needsQuickRecheck(state, { failThreshold = DEFAULT_FAIL_THRESHOLD } = {}) {
	return (state?.fails ?? 0) > 0 && (state?.fails ?? 0) < failThreshold;
}

// Идёт живая передача (busy): пробовать ли сейчас. Сервис уже «ok» — нет, передача сама доказывает.
export function shouldProbe(state, { busy = false } = {}) {
	if (!busy) return true;
	return step(HEALTH_MACHINE, state?.status ?? "checking", "BUSY", {}, {}).kind === "transition";
}
