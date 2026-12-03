// Журнал состояний — общая лента переходов всех автоматов (docs/fsm.md) для вкладки
// «Журнал состояний» экрана диагностики и для «Скопировать отчёт»: связь с реле, вход,
// очередь отправки, сводный статус, проверки сервисов (реле/Blossom/TURN), собеседники
// «Быстрой связи».
//
// Кольцевой буфер В ПАМЯТИ, как журнал загрузки (boot-log.js): описывает текущий запуск,
// живёт до перезагрузки, размер ограничен жёстко — переподключения пишутся сюда весь день.
// Пишутся только настоящие смены состояния (from ≠ to): «проигнорировано» и переходы на месте
// — шум, их и так видно в history() автомата.
//
// Запись: { id, at, source, subject, from, to, event, detail }
//   source  — "relay" | "login" | "outbox" | "status" | "health" | "quick"
//   subject — уточнение источника: сервис ("relay" | "blossom" | "turn") или собеседник (pubkey)
//   detail  — сырые факты для объяснения: { code, reason } закрытия сокета, { ms } пробы,
//             { attempts } ребра. Текст объяснения собирает экран (на языке интерфейса).
export const JOURNAL_MAX = 300;
export const JOURNAL_SOURCES = ["relay", "login", "outbox", "status", "health", "quick"];

const entries = [];
const listeners = new Set();
let seq = 0;

export function recordState({ source, subject = null, from, to, event = null, detail = null, at = Date.now() }) {
	if (from === to) return null;
	const entry = { id: ++seq, at, source, subject, from, to, event, detail };
	entries.push(entry);
	if (entries.length > JOURNAL_MAX) entries.shift();
	for (const listener of listeners) {
		try {
			listener(entry);
		} catch {
			// подписчик экрана не должен ломать автомат, который пишет в журнал
		}
	}
	return entry;
}

// Обработчик onTransition для createMachine (core/fsm): переход автомата — запись в журнал.
// detail(r, event, payload, ctx) — необязательные факты для объяснения.
export function journalTransitions(source, { subject = null, detail = null, context = null } = {}) {
	return (r, event, payload) => {
		if (r.from === r.to) return;
		let extra = null;
		try {
			extra = detail ? detail(r, event, payload, context) : null;
		} catch {
			extra = null;
		}
		recordState({ source, subject: typeof subject === "function" ? subject() : subject, from: r.from, to: r.to, event, detail: extra });
	};
}

export function getStateJournal() {
	return entries.slice();
}

// Подписка для экрана. Возвращает функцию отписки — экран обязан её вызвать при закрытии.
export function subscribeStateJournal(listener) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function stateJournalListenerCount() {
	return listeners.size;
}

// Только для тестов.
export function resetStateJournalForTests() {
	entries.length = 0;
	listeners.clear();
	seq = 0;
}
