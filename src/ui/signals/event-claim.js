// id попадает в множество до обработки, чтобы повтор того же кадра в этом
// батче не применился дважды. Если обработка не удалась, id снимается:
// иначе событие считается сделанным до конца сессии. holdCursor не даёт
// since на реконнекте перешагнуть эту метку.
// Событие, которое не откроется никогда, не должно держать курсор всю сессию.
// После EVENT_CLAIM_MAX_ATTEMPTS неудач id остаётся занятым, удержание
// снимается, since может уйти дальше.

export const EVENT_CLAIM_MAX_ATTEMPTS = 8;
const ATTEMPT_MAP_LIMIT = 4096;
const attempts = new Map();

function bumpAttempt(eventId) {
	const prev = attempts.get(eventId) ?? 0;
	if (attempts.has(eventId)) attempts.delete(eventId);
	else if (attempts.size >= ATTEMPT_MAP_LIMIT) attempts.delete(attempts.keys().next().value);
	const next = prev + 1;
	attempts.set(eventId, next);
	return next;
}

export function unclaimEvent(processed, connection, subId, event) {
	if (!event?.id) return;
	if (bumpAttempt(event.id) >= EVENT_CLAIM_MAX_ATTEMPTS) {
		connection?.releaseCursor?.(subId, event.id);
		return;
	}
	processed.delete(event.id);
	connection?.forgetSeen?.(subId, event.id);
	connection?.holdCursor?.(subId, event.id, event.created_at);
}

export function releaseEventCursor(connection, subId, eventId) {
	attempts.delete(eventId);
	connection?.releaseCursor?.(subId, eventId);
}

// Карта живёт в модуле, не в соединении. teardown нового сеанса
// (переподключение, смена аккаунта) обязан её стереть: иначе 8 провалов
// прошлого входа сжигают событие с первой же неудачи.
export function resetClaimAttempts() {
	attempts.clear();
}
