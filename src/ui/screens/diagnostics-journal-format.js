// Вкладка «Журнал состояний» экрана диагностики: подписи, объяснения и строки отчёта для записей
// общего журнала (core/diag/state-journal.js). Отдельно от разметки — проверяется тестом без DOM.
import { t } from "../signals/i18n.js";
import { localClock } from "./diagnostics-status.js";

// Состояния, у которых есть подпись в словаре (diagnostics.journal.state.<source>.<state>).
const STATES = {
	relay: ["disconnected", "switching", "connecting", "connected", "reconnecting"],
	login: ["locked", "logging-in", "ready", "login-interrupted"],
	outbox: ["idle", "sending", "waiting-for-connection"],
	health: ["checking", "ok", "bad"],
	quick: ["opening", "live", "recovering", "broken", "closed", "quiet", "connecting", "lost"],
	status: ["offline", "switching", "connecting", "reconnecting", "logging-in", "login-interrupted", "syncing", "sending", "online"],
};

const TONES = {
	relay: { connected: "good", disconnected: "bad" },
	login: { ready: "good", locked: "muted" },
	outbox: { idle: "good", sending: "good" },
	health: { ok: "good", bad: "bad", checking: "muted" },
	quick: { live: "good", broken: "bad", closed: "muted", quiet: "good", lost: "bad" },
	status: { online: "good", syncing: "good", sending: "good", offline: "bad" },
};

export function stateTone(source, state) {
	if (state == null) return "muted";
	return TONES[source]?.[state] ?? "warn";
}

export function stateLabel(source, state) {
	if (state == null) return t("diagnostics.journal.notChecked");
	if (!STATES[source]?.includes(state)) return state;
	if (source === "status") return t(`diagnostics.transport.${state}`);
	return t(`diagnostics.journal.state.${source}.${state}`);
}

// Имена сервисов Blossom и TURN — имена технологий, не переводятся.
const SERVICE_NAMES = { blossom: "Blossom", turn: "TURN" };
export function serviceName(subject) {
	return subject === "relay" ? t("diagnostics.journal.source.relay") : (SERVICE_NAMES[subject] ?? subject);
}

export function sourceLabel(source) {
	return source === "quick" ? t("shell.quickConnect") : t(`diagnostics.journal.source.${source}`);
}

// «Реле», «Сервисы · Blossom», «Быстрая связь · Маша».
export function entryTitle(entry, peerName = (pk) => pk) {
	const base = sourceLabel(entry.source);
	if (entry.source === "health" && entry.subject) return `${base} · ${serviceName(entry.subject)}`;
	if (entry.source === "quick" && entry.subject) return `${base} · ${peerName(entry.subject)}`;
	return base;
}

// Вид причины провала входа (connect-session.js, loginFailureReason) → ключ объяснения.
const LOGIN_FAIL_KEYS = { timeout: "login.failedTimeout", network: "login.failedNetwork", error: "login.failedError" };

const CLOSE_MEANINGS = new Set([1000, 1001, 1006, 1008, 1011]);
function closeText(detail) {
	const code = detail?.code;
	if (code == null) return t("diagnostics.journal.why.relay.down");
	if (CLOSE_MEANINGS.has(code)) return t("diagnostics.journal.why.relay.closedMeaning", { code, meaning: t(`diagnostics.journal.closeCode.c${code}`) });
	return t("diagnostics.journal.why.relay.closed", { code });
}

// Простое объяснение перехода на языке интерфейса; null — объяснять нечего (переход говорит сам).
export function explain(entry) {
	const { source, event, to, detail } = entry;
	const W = "diagnostics.journal.why.";
	switch (source) {
		case "relay":
			if (event === "ATTACH") return t(W + "relay.attach");
			if (event === "SWITCH") return t(W + "relay.switch");
			if (event === "STOP") return t(W + "relay.stop");
			if (to === "connected") return t(W + "relay.up");
			if (to === "reconnecting") return closeText(detail);
			return null;
		case "login":
			if (event === "BEGIN") return t(W + "login.begin");
			if (event === "READY") return t(W + "login.ready");
			if (event === "FAILED") return t(W + (LOGIN_FAIL_KEYS[detail?.kind] ?? "login.failed"));
			if (event === "RESET") return t(W + "login.reset");
			if (event === "RESUME" || event === "LINK_UP") return t(W + "login.resume");
			return null;
		case "outbox":
			if (event === "STOP") return t(W + "outbox.stop");
			if (event === "DONE") return t(W + "outbox.done");
			if (to === "waiting-for-connection") return t(W + "outbox.waiting");
			if (event === "LINK_UP") return t(W + "outbox.linkUp");
			if (to === "sending") return t(W + "outbox.sending");
			return null;
		case "health":
			if (to === "ok" && detail?.ms != null) return t(W + "health.ok", { ms: detail.ms });
			if (to === "bad") return t(W + "health.bad");
			if (to === "checking") return t(W + "health.checking");
			return null;
		case "quick":
			if (event === "VIEW") return t(W + `quick.view.${to}`);
			if (event === "RETRY") return t(W + "quick.retry");
			if (event === "CLOSE" || to === "closed") return t(W + "quick.closed");
			if (to === "live") return t(W + "quick.live");
			if (to === "recovering") return t(W + "quick.recovering");
			if (to === "broken") return t(W + "quick.broken");
			if (to === "opening" && (detail?.attempts ?? 0) > 0) return t(W + "quick.reopen", { count: detail.attempts });
			return null;
		default:
			return null;
	}
}

export function zoneLabel(date = new Date()) {
	const offset = -date.getTimezoneOffset();
	const pad = (n) => String(n).padStart(2, "0");
	return `UTC${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

// Время записи на экране: ЧЧ:ММ:СС, а если запись не сегодняшняя — с датой ДД.ММ.
export function entryClock(at, now = Date.now()) {
	const d = new Date(at);
	const n = new Date(now);
	const time = localClock(at).slice(0, 8);
	if (d.toDateString() === n.toDateString()) return time;
	return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")} ${time}`;
}

export function filterEntries(entries, filter) {
	return filter === "all" ? entries : entries.filter((e) => e.source === filter);
}

// Текущее состояние для шапки вкладки: автоматы транспорта — из них самих, сервисы и собеседники
// «Быстрой связи» — последняя запись журнала по каждому (закрытые рёбра не показываются).
export function currentState(machines, entries) {
	const health = { relay: null, blossom: null, turn: null };
	const peers = new Map();
	for (const e of entries) {
		if (e.source === "health" && e.subject in health) health[e.subject] = e.to;
		if (e.source === "quick" && e.subject && e.event !== "VIEW") peers.set(e.subject, e.to);
	}
	for (const [pk, state] of peers) if (state === "closed") peers.delete(pk);
	return {
		status: machines.status,
		relay: machines.relay.state,
		login: machines.login.state,
		outbox: machines.outbox.state,
		health,
		peers: [...peers].map(([peer, state]) => ({ peer, state })),
	};
}

// Строки для «Скопировать отчёт»: местное время с миллисекундами, сырые имена состояний и
// событий (их ищут в коде) и объяснение на языке интерфейса.
export function journalReportLines(entries) {
	const head = `state journal (${entries.length}, time ${zoneLabel()})`;
	return [
		head,
		...entries.map((e) => {
			const who = e.subject ? `${e.source}/${e.subject.length > 16 ? e.subject.slice(0, 8) : e.subject}` : e.source;
			const why = explain(e);
			const raw = e.detail?.message ? ` [${e.detail.message}]` : "";
			return `  ${localClock(e.at)} ${who} ${e.from} → ${e.to}${e.event ? ` (${e.event})` : ""}${why ? ` — ${why}` : ""}${raw}`;
		}),
	];
}
