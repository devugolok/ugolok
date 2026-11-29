// Этап 50 (CONTACTS-FSM.md §7) — "Журнал": персистентный лог сработавших
// уведомлений. notify() (notifier.js) НЕ меняется — остаётся чистой функцией
// с backend-инъекцией (существующие тесты не трогаются). notifyAndLog — тонкая
// обёртка поверх нeё: тот же результат для тоста/звука, плюс best-effort
// запись в journalEntries, если уведомление реально сработало (level !== "off").
import { db } from "../../core/store/database.js";
import { toEncryptedRow, fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { JOURNAL_ENTRIES_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";
import { notify } from "./notifier.js";
import { journalEntryIsCovered } from "./journal-read.js";

// Этап 50-довесок (пользователь, живая проверка) — createdAt (момент, когда
// ЭТО устройство записало уведомление) и occurredAt (момент, когда событие
// РЕАЛЬНО произошло — created_at исходного rumor'а/события) — РАЗНЫЕ вещи,
// расходятся ровно тогда, когда важно (догнать историю после offline/релогина).
// occurredAt — опционален у вызывающего (options.occurredAt в notifyAndLog);
// если не передан (звонки — событие ВСЕГДА "сейчас", либо вызывающий код ещё
// не прокинул), по умолчанию равен createdAt.
//
// Этап 64 (i18n генерируемого контента) — titleKey/titleParams/bodyKey/bodyParams
// (опциональны) хранятся РЯДОМ с уже отрендеренными title/body, не вместо них:
// journal.jsx предпочитает *Key (рендер через t() в ТЕКУЩЕЙ локали читателя),
// title/body — резерв для записей без ключа (старый формат, записанный ДО этого
// этапа — миграция не нужна, пользователь подтвердил, что они остаются на русском).
export async function writeJournalEntry(ownerPubkey, dbKey, { category, title, body, navTarget, occurredAt, titleKey, titleParams, bodyKey, bodyParams, dedupKey }) {
	const createdAt = Date.now();
	const entry = {
		id: crypto.randomUUID(),
		owner: ownerPubkey,
		createdAt,
		occurredAt: occurredAt ?? createdAt,
		category,
		title,
		body,
		titleKey,
		titleParams,
		bodyKey,
		bodyParams,
		navTarget,
		read: false,
		...(dedupKey ? { dedupKey } : {}),
	};
	// Курсор с другого устройства уже закрывает это событие — пишем сразу
	// прочитанным, а не плодим «новое» на каждую догонку истории.
	try {
		if (await journalEntryIsCovered(ownerPubkey, dbKey, entry)) entry.read = true;
	} catch {
		// нет курсора — запись остаётся непрочитанной, как раньше
	}
	await db.table("journalEntries").put(toEncryptedRow(entry, JOURNAL_ENTRIES_PLAINTEXT_FIELDS, dbKey));
	return entry;
}

// Сортировка по occurredAt (не createdAt) — пользователь просматривает Журнал
// как хронологию РЕАЛЬНЫХ событий (и календарь-переход, ниже в UI, опирается
// именно на эту хронологию); в подавляющем большинстве случаев (не было offline)
// они совпадают день-в-день, расхождение — только полезное исключение.
export async function listJournalEntries(ownerPubkey, dbKey) {
	const rows = await db.table("journalEntries").where("owner").equals(ownerPubkey).toArray();
	return rows.map((row) => fromEncryptedRow(row, dbKey)).sort((a, b) => b.occurredAt - a.occurredAt);
}

// read — plaintext-поле (JOURNAL_ENTRIES_PLAINTEXT_FIELDS) — update() патчит
// его прямо в сыром объекте, не трогая nonce/ciphertext title/body/navTarget.
export async function markJournalEntryRead(id) {
	await db.table("journalEntries").update(id, { read: true });
}

// "Отметить всё прочитанным" (пользователь) — read уже plaintext, фильтр по
// нему прямо на сырых строках, расшифровка не нужна вовсе.
export async function markAllJournalEntriesRead(ownerPubkey, dbKey) {
	const rows = await db.table("journalEntries").where("owner").equals(ownerPubkey).toArray();
	await Promise.all(rows.filter((row) => !row.read).map((row) => db.table("journalEntries").update(row.id, { read: true })));
}

// Живой тест 2026-10-21: чат прочитан, а записи «Журнала» о его сообщениях остались
// непрочитанными. Прочтение места (чата / канала) гасит записи, ведущие ТУДА и
// случившиеся не позже прочитанного момента. Расшифровываются только непрочитанные
// строки (navTarget зашифрован). match(navTarget, entry) -> bool. Возвращает число помеченных.
export async function markJournalEntriesReadWhere(ownerPubkey, dbKey, match, upToMs = Infinity) {
	const rows = await db.table("journalEntries").where("owner").equals(ownerPubkey).toArray();
	let marked = 0;
	for (const row of rows) {
		if (row.read) continue;
		let entry;
		try {
			entry = fromEncryptedRow(row, dbKey);
		} catch {
			continue;
		}
		if ((entry.occurredAt ?? entry.createdAt) > upToMs) continue;
		if (!entry.navTarget || !match(entry.navTarget, entry)) continue;
		await db.table("journalEntries").update(row.id, { read: true });
		marked++;
	}
	return marked;
}

// Личный чат прочитан — записи о его сообщениях (не о звонках: пропущенный звонок
// чтением переписки не «прочитан»).
export function markChatJournalRead(ownerPubkey, dbKey, contactPubkey, upToMs = Date.now()) {
	return markJournalEntriesReadWhere(ownerPubkey, dbKey, (nav, entry) => entry.category === "messages" && nav.screen === "messages" && nav.contactPubkey === contactPubkey, upToMs);
}

// Канал прочитан до lastReadAt (секунды, общий курсор постов/комментариев/чата канала) —
// кроме жалоб модерации: их разбирают отдельно.
export function markChannelJournalRead(ownerPubkey, dbKey, channelId, lastReadAtSec) {
	return markJournalEntriesReadWhere(ownerPubkey, dbKey, (nav) => nav.screen === "channels" && nav.channelId === channelId && nav.subTab !== "moderation", lastReadAtSec * 1000);
}

// Повтор того же события (та же заявка, пока её не приняли и не отклонили)
// не плодит вторую запись и второй тост: строка с этим dedupKey обновляется
// на месте. occurredAt не едет назад — старая редоставка не должна прятать
// более свежую попытку.
async function updateJournalByDedupKey(ownerPubkey, dbKey, category, options) {
	const rows = await db.table("journalEntries").where("owner").equals(ownerPubkey).toArray();
	const existing = rows.find((row) => row.dedupKey === options.dedupKey);
	if (!existing) return false;
	const prev = fromEncryptedRow(existing, dbKey);
	const occurredAt = Math.max(prev.occurredAt ?? 0, options.occurredAt ?? Date.now());
	await db.table("journalEntries").put(
		toEncryptedRow(
			{
				...prev,
				category,
				title: options.title,
				body: options.body,
				navTarget: options.navTarget ?? prev.navTarget,
				occurredAt,
				titleKey: options.titleKey,
				titleParams: options.titleParams,
				bodyKey: options.bodyKey,
				bodyParams: options.bodyParams,
				dedupKey: options.dedupKey,
			},
			JOURNAL_ENTRIES_PLAINTEXT_FIELDS,
			dbKey,
		),
	);
	return true;
}

// Заявку приняли, отклонили или начали разговор заново — запись о ней
// больше не «новое». Ключ открытый, расшифровка не нужна.
export async function markJournalDedupRead(ownerPubkey, dedupKey) {
	if (!dedupKey) return;
	const rows = await db.table("journalEntries").where("owner").equals(ownerPubkey).toArray();
	await Promise.all(rows.filter((row) => row.dedupKey === dedupKey && !row.read).map((row) => db.table("journalEntries").update(row.id, { read: true })));
}

export async function notifyAndLog(ownerPubkey, dbKey, settings, category, subcategory, options, entityId, backend) {
	// Живой тест 12.11.2026 (NAY-76): человек уже пометил уведомления
	// прочитанными, а при открытии приложения история приехала снова и
	// тосты всплыли поверх звонка. Курсор журнала закрывает событие —
	// не показываем и не заводим новую непрочитанную запись.
	try {
		const occurredAt = options?.occurredAt ?? Date.now();
		const covered = await journalEntryIsCovered(ownerPubkey, dbKey, {
			category,
			occurredAt,
			createdAt: occurredAt,
			titleKey: options?.titleKey,
			navTarget: options?.navTarget,
			dedupKey: options?.dedupKey,
		});
		if (covered) return "covered";
	} catch {
		// нет курсора — обычный путь
	}
	if (options?.dedupKey) {
		try {
			if (await updateJournalByDedupKey(ownerPubkey, dbKey, category, options)) return "deduped";
		} catch {
			// не смогли обновить — ниже обычный путь, лучше вторая запись, чем тишина
		}
	}
	const level = notify(settings, category, subcategory, options, entityId, backend);
	if (level !== "off") {
		try {
			await writeJournalEntry(ownerPubkey, dbKey, {
				category,
				title: options.title,
				body: options.body,
				navTarget: options.navTarget,
				occurredAt: options.occurredAt,
				titleKey: options.titleKey,
				titleParams: options.titleParams,
				bodyKey: options.bodyKey,
				bodyParams: options.bodyParams,
				dedupKey: options.dedupKey,
			});
		} catch {
			// персистентность Журнала — best-effort, тот же принцип, что остальные
			// non-critical записи в этой кодовой базе (ensureProfilesFetched и т.п.)
		}
	}
	return level;
}
