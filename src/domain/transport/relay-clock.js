// Часы клиента и часы strfry на острове. Эфемерные kind (звонок 20075,
// присутствие 20078, AUTH 22242) старше rejectEphemeralEventsOlderThanSeconds
// (на своём сервере это 60) релей отвергает как "invalid: ephemeral event expired".
// Обычный текст (kind 1059) при этом проходит: окно для неэфемерных — годы.
// Живой прогон NAY-134: один клиент читает чужое присутствие и не может записать
// своё. Сдвиг берём из created_at событий, которые релей уже принял, и из текста
// OK. Потолок 840 с — ниже rejectEventsNewerThanSeconds (900), чтобы поправка
// сама не стала "created_at too late".

const MAX_OFFSET_SEC = 840;
const STEP_SEC = 120;

let offsetSec = 0;

export function resetRelayClock() {
	offsetSec = 0;
}

export function relayClockOffsetSec() {
	return offsetSec;
}

export function relayNowSec(nowSec = Math.floor(Date.now() / 1000)) {
	return nowSec + offsetSec;
}

// created_at чужого события, которое релей уже принял, — нижняя оценка часов релея.
export function noteObservedCreatedAt(createdAtSec, nowSec = Math.floor(Date.now() / 1000)) {
	if (typeof createdAtSec !== "number" || !Number.isFinite(createdAtSec)) return offsetSec;
	const ahead = Math.trunc(createdAtSec - nowSec);
	if (ahead > offsetSec && ahead <= MAX_OFFSET_SEC) offsetSec = ahead;
	return offsetSec;
}

// "clock-behind" | "clock-ahead" | "permanent" | "retry"
export function classifyRelayReject(reason) {
	const text = String(reason || "");
	if (!text) return "retry";
	if (/ephemeral event expired|created_at too early/i.test(text)) return "clock-behind";
	if (/created_at too late/i.test(text)) return "clock-ahead";
	if (/^(blocked|auth-required|invalid):/i.test(text) || /event too large/i.test(text)) return "permanent";
	return "retry";
}

export function noteRelayReject(reason) {
	const kind = classifyRelayReject(reason);
	if (kind === "clock-behind") offsetSec = Math.min(MAX_OFFSET_SEC, offsetSec + STEP_SEC);
	if (kind === "clock-ahead") offsetSec = Math.max(-MAX_OFFSET_SEC, offsetSec - STEP_SEC);
	return kind;
}
