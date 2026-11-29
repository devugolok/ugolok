import { signal } from "@preact/signals";
import { listJournalEntries, markJournalEntryRead, markAllJournalEntriesRead, markChatJournalRead, markChannelJournalRead } from "../../domain/notifications/journal.js";
import { markJournalReadAll, markJournalReadKey, markJournalReadChat, markJournalReadChannel } from "../../domain/notifications/journal-read.js";
import { navigateFromNotification } from "./notification-nav.js";
import { privKeySig } from "./auth.js";
import { netPublish as publish } from "./net-publish.js";

// Курсор на аккаунт. Ключа ещё нет (экран открыт до входа) — локальные флаги
// уже стоят, сеть не трогаем.
async function publishCursor(fn) {
	const privKey = privKeySig.value;
	if (!privKey) return;
	try {
		await fn(privKey);
	} catch {
		// журнал вспомогательный
	}
}

// Этап 50 (CONTACTS-FSM.md §7) — сигнал полностью пересчитывается из БД (не
// инкрементально) на каждый вызов refreshJournal, тот же принцип, что
// contacts.js/groups.js — простой список для персонального лога, без нужды в
// собственном runtime/Map.
export const journalEntries = signal([]);

export async function refreshJournal(ownerPubkey, dbKey) {
	journalEntries.value = await listJournalEntries(ownerPubkey, dbKey);
}

// Клик по записи "Журнала" — помечает read (если ещё не прочитана) И переходит
// "к месту события" тем же механизмом, что уже используют тосты/нативные
// уведомления (navigateFromNotification/pendingNavTarget, app.jsx).
export async function openJournalEntry(ownerPubkey, dbKey, entry) {
	if (!entry.read) {
		await markJournalEntryRead(entry.id);
		await publishCursor((privKey) => markJournalReadKey(ownerPubkey, privKey, dbKey, entry, publish));
		await refreshJournal(ownerPubkey, dbKey);
	}
	navigateFromNotification(entry.navTarget);
}

// "Отметить всё прочитанным" (пользователь, живая проверка).
export async function markAllRead(ownerPubkey, dbKey) {
	await markAllJournalEntriesRead(ownerPubkey, dbKey);
	await publishCursor((privKey) => markJournalReadAll(ownerPubkey, privKey, dbKey, publish));
	await refreshJournal(ownerPubkey, dbKey);
}

// Точечное "прочитано" на одной записи — обратимая альтернатива
// разрушительному markAllRead: помечает read БЕЗ навигации (в отличие от
// openJournalEntry, который делает и то, и другое). Нужно вкладке "Новое":
// человек разбирает список, не уходя с экрана.
export async function markOneRead(ownerPubkey, dbKey, entryId) {
	const entry = journalEntries.value.find((e) => e.id === entryId);
	await markJournalEntryRead(entryId);
	if (entry) await publishCursor((privKey) => markJournalReadKey(ownerPubkey, privKey, dbKey, entry, publish));
	await refreshJournal(ownerPubkey, dbKey);
}

// Прочтение чата/канала гасит и записи «Журнала» о нём (best-effort: сбой не мешает чтению).
export async function syncChatJournalRead(ownerPubkey, dbKey, contactPubkey) {
	try {
		const marked = await markChatJournalRead(ownerPubkey, dbKey, contactPubkey);
		await publishCursor((privKey) => markJournalReadChat(ownerPubkey, privKey, dbKey, contactPubkey, Date.now(), publish));
		if (marked > 0) await refreshJournal(ownerPubkey, dbKey);
	} catch {
		// журнал — вспомогательный, чтение чата важнее
	}
}

export async function syncChannelJournalRead(ownerPubkey, dbKey, channelId, lastReadAtSec) {
	try {
		const marked = await markChannelJournalRead(ownerPubkey, dbKey, channelId, lastReadAtSec);
		await publishCursor((privKey) => markJournalReadChannel(ownerPubkey, privKey, dbKey, channelId, lastReadAtSec * 1000, publish));
		if (marked > 0) await refreshJournal(ownerPubkey, dbKey);
	} catch {
		// то же
	}
}
