// Часть B (READ-STATUS-AND-LAST-SEEN-TZ.md) — производная «последняя активность».
// lastSeenAt = max(created_at) по событиям, авторство которых доказано контактом.
// Отдельного флага «онлайн» нет. Kind 20078 — такое же доказанное событие:
// его публикуют, только пока сессия на нужном реле, и оно кормит ту же запись.
// chatActivity — свежесть переписки для сортировки сайдбара, сюда не смешиваем
// (профиль/443 не должны поднимать диалог в списке).

import { db } from "../../core/store/database.js";

export const LAST_SEEN_CLOCK_SKEW_SEC = 900;

// Сопряжение: «в сети» и last seen кормит только сессия на реле инстанса
// (kind 20078 с этого релея). Текст с официального релея иначе выглядит
// как живая сессия, хотя звонок туда не доходит (NAY-134).
let requireSessionPresence = false;
const presenceListeners = new Set();

export function setRequireSessionPresence(on) {
	requireSessionPresence = !!on;
}

export function onPeerPresence(fn) {
	presenceListeners.add(fn);
	return () => presenceListeners.delete(fn);
}

function notifyPresence() {
	for (const fn of presenceListeners) {
		try {
			fn();
		} catch {
			// экран настроек не должен ронять запись присутствия
		}
	}
}

export async function notePeerActivity(ownerPubkey, contactPubkey, createdAtSec, nowSec = Math.floor(Date.now() / 1000), options = {}) {
	if (requireSessionPresence && options?.session !== true) return;
	if (!ownerPubkey || !contactPubkey || ownerPubkey === contactPubkey) return;
	if (typeof createdAtSec !== "number" || !Number.isFinite(createdAtSec)) return;
	if (createdAtSec > nowSec + LAST_SEEN_CLOCK_SKEW_SEC) return;
	const existing = await db.table("peerPresence").get([ownerPubkey, contactPubkey]);
	const lastSeenAt = Math.max(existing?.lastSeenAt ?? 0, createdAtSec);
	if (existing && lastSeenAt === existing.lastSeenAt) return;
	await db.table("peerPresence").put({ ownerPubkey, contactPubkey, lastSeenAt, updatedAt: nowSec });
	notifyPresence();
}

export async function getPeerLastSeenAt(ownerPubkey, contactPubkey) {
	const row = await db.table("peerPresence").get([ownerPubkey, contactPubkey]);
	return row?.lastSeenAt;
}

export function clampLastSeenAt(lastSeenAt, nowSec = Math.floor(Date.now() / 1000)) {
	if (typeof lastSeenAt !== "number" || lastSeenAt <= 0) return null;
	return Math.min(lastSeenAt, nowSec);
}
