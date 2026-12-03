// Журнал загрузки — кольцевой буфер В ПАМЯТИ, не в базе. Хранить его в
// IndexedDB было бы неверно по существу: журнал описывает ТЕКУЩИЙ запуск
// приложения, и запись прошлого запуска в нём вводила бы в заблуждение
// ("почему реле не отвечало?" — а это было вчера). Живёт от загрузки
// страницы до перезагрузки, ровно как и предмет описания.
//
// Размер ограничен жёстко: экран диагностики может быть открыт часами, а
// переподключения к реле пишутся сюда каждый раз. Без потолка это утечка.
const MAX_ENTRIES = 200;

const entries = [];
const listeners = new Set();
const startedAt = Date.now();

// i18n — {key, params}: ключ перевода (экран показывает запись на языке интерфейса). core не знает
// про t(), поэтому message — русский запасной текст для тестов и записей без ключа.
function push(level, message, i18n) {
	const entry = { at: Date.now() - startedAt, level, message };
	if (i18n?.key) {
		entry.key = i18n.key;
		if (i18n.params) entry.params = i18n.params;
	}
	entries.push(entry);
	if (entries.length > MAX_ENTRIES) entries.shift();
	for (const listener of listeners) listener();
}

// level: "info" | "warn" | "error". Разделение нужно не для цвета, а для
// счётчика проблем на экране — "сколько всего записей" бесполезно,
// "сколько из них тревожных" отвечает на вопрос человека.
export function logInfo(message, i18n) {
	push("info", message, i18n);
}

export function logWarn(message, i18n) {
	push("warn", message, i18n);
}

export function logError(message, i18n) {
	push("error", message, i18n);
}

export function getBootLog() {
	return entries.slice();
}

export function countProblems() {
	return entries.filter((e) => e.level !== "info").length;
}

// Подписка для UI. Возвращает функцию отписки — обязательна, иначе
// размонтированный экран диагностики продолжит держать ссылку и
// перерисовываться в фоне при каждом переподключении реле.
export function subscribeBootLog(listener) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

// Только для тестов — в приложении журнал не сбрасывается никогда.
export function resetBootLogForTests() {
	entries.length = 0;
	listeners.clear();
}
