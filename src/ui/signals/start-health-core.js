// Состояние сервисов на стартовом экране — чистая логика, без сети и сигналов.
// Порог «медленно» — 500 мс: на мобильной сети 150–300 мс до relay нормально, а при 500+ уже
// чувствуется в отправке сообщений и ответах.
export const SLOW_MS = 500;

// Результат одной пробы {ok, ms} -> строка таблицы.
export function rowFromProbe(result, slowMs = SLOW_MS) {
	if (!result || !result.ok) return { status: "bad", ms: null };
	const ms = Number.isFinite(result.ms) ? Math.round(result.ms) : null;
	return { status: ms !== null && ms > slowMs ? "slow" : "ok", ms };
}

// Одна строка для всей страницы:
//   checking — идёт замер (мигает спокойно только он)
//   bad      — нет связи с сервером сообщений
//   files    — сообщения идут, файлы и фото — нет
//   calls    — всё работает, кроме звонков (бывает после входа: до входа TURN не проверить)
//   slow     — работает, но ответ дольше 500 мс
//   good     — всё хорошо
//   idle     — ещё не мерили
export function deriveStartStatus({ relay, blossom, turn }) {
	const rows = [relay, blossom];
	if (rows.some((r) => r?.status === "checking")) return "checking";
	if (rows.every((r) => !r || r.status === "idle")) return "idle";
	if (relay?.status === "bad") return "bad";
	if (blossom?.status === "bad") return "files";
	if (turn?.status === "bad") return "calls";
	if (relay?.status === "slow" || blossom?.status === "slow" || turn?.status === "slow") return "slow";
	return "good";
}
