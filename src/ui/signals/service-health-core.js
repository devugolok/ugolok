// Ядро общего владельца проверок сервисов (relay, Blossom, TURN) — без зависимостей от транспорта:
// сигнал состояния, одна проба по таймеру (startHealthRunner) и счётчик владельцев
// (acquireHealthOwners). Какие пробы запускать, решает service-health.js.
import { signal } from "@preact/signals";
import { recordState } from "../../core/diag/state-journal.js";
import { initialHealthState, applyProbeResult, needsQuickRecheck, shouldProbe, RECHECK_AFTER_FAIL_MS } from "../components/service-health-state.js";

export const POLL_MS = 45_000;
// Локальное наблюдение (без сети) у сервисов с manual: как часто смотреть на состояние своего сокета.
export const OBSERVE_MS = 5_000;
export const SERVICE_KINDS = ["relay", "blossom", "turn"];

export const serviceHealth = signal({ relay: initialHealthState(), blossom: initialHealthState(), turn: initialHealthState() });

// «Замерить снова» на экране диагностики — внеочередная проба у ОБЩЕГО владельца (не своя вторая
// проба): число в боковой панели и на экране обновляются вместе. Пропуск «идёт передача» здесь не
// действует — человек попросил замер явно. kinds — только эти сервисы (по умолчанию все).
const recheckListeners = new Set();
export function requestServiceRecheck(kinds = null) {
	for (const fn of [...recheckListeners]) fn(kinds);
}

// Один сервис: опрос раз в POLL_MS, быстрая перепроверка после одиночного провала.
// subscribe(rerun) — событие, после которого пробу стоит повторить сразу.
// probe() может вернуть { pending: true } — «ещё рано проверять» (строка «проверка…»).
// options.failThreshold — сколько провалов подряд нужно для «недоступен»; options.isBusy() —
// идёт живая передача: пробу поверх «ok» пропускаем; options.isAlive() — независимое
// доказательство работы (relay: открытый сокет с живыми кадрами): провал не понижает статус.
// options.manual — сетевой пробы сам по себе сервис не делает НИКОГДА: ни при старте, ни по таймеру,
// ни быстрой перепроверкой; только по requestServiceRecheck (экран «Диагностика»: открытие и
// «Замерить снова»). Так у relay (решение пользователя 2026-10-22: все клиенты раз в 45 с — лишняя
// нагрузка на сервер). Статус между замерами — options.observe(), без сети: "alive" (свой сокет
// открыт и кадры идут — ok, последнее число сохраняется), "down" (сокет закрыт — провал, после
// порога «недоступен»), null — без изменений. Смотрим раз в observeMs.
export function startHealthRunner(kind, probe, subscribe, options = {}, { onState, pollMs = POLL_MS, observeMs = OBSERVE_MS } = {}) {
	let cancelled = false;
	let seq = 0;
	let current = initialHealthState();
	let recheckTimer = null;
	const failThreshold = options.failThreshold ?? 1;

	function commit(next) {
		// Смена статуса сервиса — запись журнала состояний (экран диагностики, вкладка «Журнал»).
		if (next.status !== current.status) recordState({ source: "health", subject: kind, from: current.status, to: next.status, detail: next.ms != null ? { ms: next.ms } : null });
		current = next;
		onState?.(next);
		if (recheckTimer) clearTimeout(recheckTimer);
		recheckTimer = !options.manual && needsQuickRecheck(next, { failThreshold }) ? setTimeout(run, RECHECK_AFTER_FAIL_MS) : null;
	}

	function observe() {
		if (cancelled) return;
		const seen = options.observe?.();
		if (seen !== "alive" && seen !== "down") return;
		const next = applyProbeResult(current, null, { failThreshold, alive: seen === "alive" });
		if (next.status === current.status && next.ms === current.ms && next.fails === current.fails) return;
		commit(next);
	}

	async function run({ force = false } = {}) {
		if (cancelled) return;
		if (!force && !shouldProbe(current, { busy: Boolean(options.isBusy?.()) })) return;
		const mine = ++seq;
		let result;
		try {
			result = await probe();
		} catch {
			result = null;
		}
		if (cancelled || mine !== seq) return;
		commit(applyProbeResult(current, result, { failThreshold, alive: Boolean(options.isAlive?.()) }));
	}

	let id;
	if (options.manual) {
		observe();
		id = setInterval(observe, observeMs);
	} else {
		run();
		id = setInterval(run, pollMs);
	}
	const unsubscribe = subscribe ? subscribe(() => run()) : null;
	const onRecheck = (kinds) => {
		if (!kinds || kinds.includes(kind)) run({ force: true });
	};
	recheckListeners.add(onRecheck);
	return () => {
		cancelled = true;
		recheckListeners.delete(onRecheck);
		clearInterval(id);
		if (recheckTimer) clearTimeout(recheckTimer);
		unsubscribe?.();
	};
}

let owners = 0;
let stopAll = null;

// Взять проверки сервисов (вызывать из useEffect и вернуть результат как очистку).
// Повторный вызов той же функции освобождения — без эффекта.
export function acquireHealthOwners(start) {
	owners += 1;
	if (owners === 1) stopAll = start();
	let released = false;
	return () => {
		if (released) return;
		released = true;
		owners -= 1;
		if (owners === 0) {
			stopAll?.();
			stopAll = null;
			serviceHealth.value = { relay: initialHealthState(), blossom: initialHealthState(), turn: initialHealthState() };
		}
	};
}

export function serviceHealthOwnerCount() {
	return owners;
}
