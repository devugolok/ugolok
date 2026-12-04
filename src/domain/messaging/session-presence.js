// Эфемерное «я на связи» (kind 20078). Это не отдельный флаг онлайн:
// событие кормит тот же notePeerActivity, что и обычные сообщения.
// Публикуется, только пока сессия реально на нужном реле
// (остров, если сопряжены, иначе пул). Старые клиенты kind не читают.

import { sign } from "../../core/crypto/sign.js";
import { relayNowSec } from "../transport/relay-clock.js";

export const SESSION_PRESENCE_KIND = 20078;
export const SESSION_PRESENCE_INTERVAL_MS = 20_000;
// Дольше интервала и короче жизни эфемерного события на strfry (300 с),
// чтобы подпись «в сети» не гасла между двумя удачными публикациями.
export const PRESENCE_FRESH_MS = 90_000;

export function buildSessionPresenceEvent(privKey, createdAt = relayNowSec()) {
	return sign({ kind: SESSION_PRESENCE_KIND, tags: [], content: "", created_at: createdAt }, privKey);
}

export function isPresenceFresh(lastSeenAtSec, nowSec) {
	if (typeof lastSeenAtSec !== "number" || !Number.isFinite(lastSeenAtSec) || lastSeenAtSec <= 0) return false;
	if (typeof nowSec !== "number" || !Number.isFinite(nowSec)) return false;
	const age = nowSec - lastSeenAtSec;
	return age >= 0 && age < PRESENCE_FRESH_MS / 1000;
}
