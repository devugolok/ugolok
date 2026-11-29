// Один сеанс транспорта на pubkey. Пока connect() ещё в await и пула ещё нет,
// второй вход присоединяется к тому же промису. teardown увеличивает поколение:
// старый connect после await видит чужой token и не пишет connection.
//
// Фаза входа — автомат LOGIN_MACHINE (core/fsm, docs/fsm.md; ревью архитектуры 2026-10-21,
// «дыра входа»):
//   locked → logging-in → ready              connect() дошёл до конца (READY)
//                       → login-interrupted  connect() бросил или прервался на середине (FAILED)
//   login-interrupted → logging-in           повтор входа (BEGIN)
//   любое → locked                           teardown: выход, смена relay, новый вход (RESET)
// Раньше «готово» означало «пул есть и подключён»: если relay не ответил за 8 с или
// connect() упал посреди шагов, пул сам переподключался, и повторный вход видел
// «готово» — издатель и подписки из хвоста connect() не создавались до перезапуска.
// Теперь «ready» — только после полного входа; прерванный вход с живым пулом — повод
// довести вход заново (begin → "start"), а не выйти.
// Решения «связь вернулась» (RESUME) и «пул снова на связи» (LINK_UP) — тоже в таблице:
// прерванный вход продолжается (continueLogin), готовый — быстро будится (wake), без входа заново.
import { createMachine } from "../../core/fsm/fsm.js";
import { journalTransitions } from "../../core/diag/state-journal.js";

const continueLogin = { action: (ctx, p) => (p.decision = ctx.inflight ? "busy" : "login") };
const wake = { action: (_c, p) => (p.decision = "wake") };

export const LOGIN_MACHINE = {
	id: "login",
	initial: "locked",
	on: { RESET: "locked", BEGIN: "logging-in" },
	states: {
		// Нет входа: до unlock, после lock или сброса перед новым входом/сменой relay.
		locked: { ignore: ["READY", "FAILED", "RESUME", "LINK_UP"] },
		"logging-in": {
			// вход уже идёт — «связь вернулась» его не перезапускает, но пул будится: шаг входа,
			// ждущий связи, пройдёт быстрее
			on: { READY: "ready", FAILED: "login-interrupted", RESUME: wake },
			ignore: ["LINK_UP"],
		},
		ready: {
			on: { RESUME: wake },
			// пул сам переподключился после готового входа — вход не нужен (подписки переживают обрыв)
			ignore: ["READY", "FAILED", "LINK_UP"],
		},
		"login-interrupted": {
			on: { RESUME: continueLogin, LINK_UP: continueLogin },
			ignore: ["READY", "FAILED"],
		},
	},
};

// Старые имена фаз (диагностика и тесты знают их): idle / connecting / ready / failed.
// Почему вход не дошёл до конца — для журнала состояний: вид причины (переводится на экране) и
// короткий текст ошибки (только в «Скопировать отчёт»; ключей и адресов в нём нет — это тексты
// throw из transport/*, а pubkey/адреса реле в них и так не секрет). Без ошибки — "unfinished":
// connect() завершился, но до последнего шага не дошёл (сеанс сменился, связь пропала).
export function loginFailureReason(err) {
	if (err == null) return { kind: "unfinished" };
	const message = String(err?.message ?? err).slice(0, 160);
	if (/таймаут|timeout|timed out/i.test(message)) return { kind: "timeout", message };
	if (/нет активного соединения|нет готового|websocket|network|fetch|offline|сокет|соединени/i.test(message)) return { kind: "network", message };
	return { kind: "error", message };
}

const PHASE_NAME = { locked: "idle", "logging-in": "connecting", ready: "ready", "login-interrupted": "failed" };

export function createConnectSession() {
	const ctx = { epoch: 0, pubkey: null, inflight: null };
	const machine = createMachine(LOGIN_MACHINE, { context: ctx, logSize: 40, onTransition: journalTransitions("login", { detail: (r, event, payload) => (event === "FAILED" ? (payload?.reason ?? null) : null) }) });

	function bump() {
		ctx.epoch += 1;
		ctx.pubkey = null;
		ctx.inflight = null;
		machine.send("RESET");
		return ctx.epoch;
	}

	function token() {
		return ctx.epoch;
	}

	function isLive(captured) {
		return captured === ctx.epoch;
	}

	function begin(nextPubkey, hasConnection) {
		if (ctx.pubkey === nextPubkey && ctx.inflight) return { action: "join", promise: ctx.inflight };
		if (ctx.pubkey === nextPubkey && hasConnection && machine.current === "ready") return { action: "ready" };
		return { action: "start" };
	}

	function track(nextPubkey, promise) {
		ctx.pubkey = nextPubkey;
		machine.send("BEGIN");
		// Причина провала — для журнала состояний: обработчик только наблюдает (ошибку по-прежнему
		// получает вызывающий через wrapped), регистрируется раньше finally — значит, успевает первым.
		let failure = null;
		promise.catch((err) => {
			failure = err;
		});
		const wrapped = promise.finally(() => {
			if (ctx.inflight !== wrapped) return; // сеанс уже сменился (bump) — его фаза не наша
			ctx.inflight = null;
			machine.send("FAILED", { reason: loginFailureReason(failure) }); // в ready (вход дошёл до конца) FAILED проигнорирован
		});
		ctx.inflight = wrapped;
		return wrapped;
	}

	// connect() дошёл до последнего шага в живом поколении.
	function markReady(captured) {
		if (captured === ctx.epoch) machine.send("READY");
	}

	// Вход этого pubkey начат, но не завершён и сейчас не идёт — его надо довести.
	function needsLogin(p) {
		return ctx.pubkey === p && machine.current === "login-interrupted" && !ctx.inflight;
	}

	// «Связь вернулась» / «пул снова на связи»: что делать по таблице — "login" (довести вход),
	// "wake" (вход готов — разбудить связь), "busy" (вход уже идёт), null (входа нет).
	function decide(event, p) {
		if (ctx.pubkey !== p) return null;
		const payload = { decision: null };
		machine.send(event, payload);
		return payload.decision;
	}

	return {
		bump,
		token,
		isLive,
		begin,
		track,
		markReady,
		phase: () => PHASE_NAME[machine.current],
		pubkey: () => ctx.pubkey,
		needsLogin,
		decide,
		machine,
	};
}
