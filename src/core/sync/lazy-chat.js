import Dexie, { liveQuery } from 'dexie';
import { db } from '../store/database.js';
import { parseDeletionText } from '../../domain/messaging/deletions.js';
import { parseEditText } from '../../domain/messaging/edits.js';
import { parseCursorText } from '../../domain/messaging/peer-cursors.js';
import { parseReactionText } from '../../domain/messaging/reactions.js';
import { normalizeMessageAttachments } from '../../domain/messaging/chat.js';
import { toEncryptedRow, fromEncryptedRow } from '../store/encrypted-table.js';
import { CHAT_SYNC_STATE_PLAINTEXT_FIELDS } from '../store/table-fields.js';

// Сколько обычных сообщений открывает экран за один заход. Служебные строки
// (правка, удаление, курсор, реакция) в это число не входят.
export const CHAT_WINDOW_LIMIT = 100;

const CHAT_INDEX = '[ownerPubkey+chatId+lamportTs+senderPubkey+id]';
// Сырых строк на страницу индекса. Служебные с флагом ctl пропускаются без
// расшифровки, поэтому страница больше видимого окна.
const CHAT_INDEX_PAGE = 80;

// Живое обновление открытой переписки НЕЗАВИСИМО от счётчика messagingActivity
// (живой баг 2026-10-20: новое сообщение появлялось только после переоткрытия чата —
// путь «событие -> bumpMessagingActivity» где-то пропускался). Dexie liveQuery
// следит за числом строк этой переписки в IndexedDB: новая строка (сообщение,
// правка/удаление — у них тоже своя строка) -> onChange(). Первое значение —
// исходное состояние, не изменение. Возвращает функцию отписки.
export function watchChatMessages(ownerPubkey, contactPubkey, onChange, { live = liveQuery } = {}) {
    let last;
    let first = true;
    const subscription = live(() => db.table('messages').where('[ownerPubkey+chatId]').equals([ownerPubkey, contactPubkey]).count()).subscribe({
        next: (count) => {
            if (first) {
                first = false;
                last = count;
                return;
            }
            if (count !== last) {
                last = count;
                onChange(count);
            }
        },
        error: () => {},
    });
    return () => subscription.unsubscribe();
}

// msgId своих сообщений этой переписки, которые стоят в очереди до установления переписки
// (pendingOutgoingMessages, И3/И4). msgId — открытое поле строки (PENDING_OUTGOING_MESSAGES_PLAINTEXT_FIELDS),
// расшифровка не нужна. Старые записи без msgId (до этапа 1) в выборку не попадают — у них нет строки в messages.
export async function loadPendingOutgoingMsgIds(ownerPubkey, contactPubkey) {
    const rows = await db.table('pendingOutgoingMessages').where('[ownerPubkey+contactPubkey]').equals([ownerPubkey, contactPubkey]).toArray();
    return new Set(rows.map((r) => r.msgId).filter((id) => typeof id === 'string' && id.length > 0));
}

function isVisibleChatMessage(message) {
    return parseDeletionText(message.text) === null && parseEditText(message.text) === null && parseCursorText(message.text) === null && parseReactionText(message.text) === null;
}

// ctl — открытый флаг служебной строки. Старые строки без флага узнаём только
// после расшифровки, их нельзя отбрасывать по одному отсутствию ctl.
function visibleFromRow(row, dbKey) {
    if (row.ctl) return null;
    const message = normalizeMessageAttachments(fromEncryptedRow(row, dbKey));
    if (!isVisibleChatMessage(message)) return null;
    return message;
}

// Верхняя граница исключающая: null — самый новый край индекса.
// Идём от новых к старым и останавливаемся, как только видимых набралось
// limit+1 (лишнее нужно только чтобы понять hasMore). Вся переписка при
// этом не расшифровывается.
async function readVisibleBefore(ownerPubkey, contactPubkey, dbKey, upperExclusive, limit) {
    const visible = [];
    let upper = upperExclusive;
    let guard = null;
    while (visible.length <= limit) {
        // Нижняя граница — префикс чата, как у getUnreadCount: minKey меньше
        // любого Lamport. Верх без курсора — maxKey и он исключён, реальное
        // сообщение туда не попадает. С курсором верх — ключ якоря, тоже
        // исключающий, само якорное сообщение в страницу не входит.
        const rangeUpper = upper
            ? [ownerPubkey, contactPubkey, upper[0], upper[1], upper[2]]
            : [ownerPubkey, contactPubkey, Dexie.maxKey];
        const raw = await db.table('messages')
            .where(CHAT_INDEX)
            .between([ownerPubkey, contactPubkey, Dexie.minKey], rangeUpper, true, false)
            .reverse()
            .limit(CHAT_INDEX_PAGE)
            .toArray();
        if (raw.length === 0) break;
        const oldest = raw[raw.length - 1];
        const oldestKey = `${oldest.lamportTs}\0${oldest.senderPubkey}\0${oldest.id}`;
        if (oldestKey === guard) break;
        guard = oldestKey;
        for (const row of raw) {
            const message = visibleFromRow(row, dbKey);
            if (!message) continue;
            visible.push(message);
            if (visible.length > limit) break;
        }
        if (visible.length > limit || raw.length < CHAT_INDEX_PAGE) break;
        upper = [oldest.lamportTs, oldest.senderPubkey, oldest.id];
    }
    const hasMore = visible.length > limit;
    return { messages: visible.slice(0, limit).reverse(), hasMore };
}

export async function loadChatWindow(ownerPubkey, contactPubkey, dbKey, { limit = CHAT_WINDOW_LIMIT, beforeSeq } = {}) {
    // Ненайденный beforeSeq — как раньше: окно последних, не пустой список.
    // Служебный seq в видимой ленте не встречается, его тоже не считаем курсором.
    let upper = null;
    if (beforeSeq !== undefined) {
        const anchor = await db.table('messages').get(beforeSeq);
        if (anchor && anchor.ownerPubkey === ownerPubkey && anchor.chatId === contactPubkey) {
            const message = visibleFromRow(anchor, dbKey);
            if (message) upper = [message.lamportTs, message.senderPubkey, message.id];
        }
    }
    return readVisibleBefore(ownerPubkey, contactPubkey, dbKey, upper, limit);
}

// Строки, появившиеся после уже показанного seq. Нужны, когда человек ушёл
// вверх и держит загруженный префикс: новое сообщение может встать не в
// хвост (запоздавший Lamport), а правка старого пузыря не меняет его seq.
export async function loadChatChangesAfterSeq(ownerPubkey, contactPubkey, dbKey, afterSeq) {
    const raw = await db.table('messages').where(':id').above(afterSeq).toArray();
    let maxSeq = afterSeq;
    const newcomers = [];
    const touchIds = new Set();
    const deletedIds = [];
    for (const row of raw) {
        if (typeof row.seq === 'number' && row.seq > maxSeq) maxSeq = row.seq;
        if (row.ownerPubkey !== ownerPubkey || row.chatId !== contactPubkey) continue;
        const message = normalizeMessageAttachments(fromEncryptedRow(row, dbKey));
        const edit = parseEditText(message.text);
        if (edit) {
            touchIds.add(edit.msgId);
            continue;
        }
        const deleted = parseDeletionText(message.text);
        if (typeof deleted === 'string' && deleted.length > 0) {
            touchIds.add(deleted);
            continue;
        }
        const reaction = parseReactionText(message.text);
        if (reaction) {
            touchIds.add(reaction.msgId);
            continue;
        }
        if (parseCursorText(message.text) !== null) continue;
        if (!isVisibleChatMessage(message)) continue;
        newcomers.push(message);
    }
    const updates = [];
    for (const msgId of touchIds) {
        const row = await db.table('messages').where('[ownerPubkey+chatId+msgId]').equals([ownerPubkey, contactPubkey, msgId]).first();
        if (!row) {
            deletedIds.push(msgId);
            continue;
        }
        const message = visibleFromRow(row, dbKey);
        if (message) updates.push(message);
        else deletedIds.push(msgId);
    }
    return { newcomers, updates, deletedIds, maxSeq };
}

export async function markWindowLoaded(ownerPubkey, dbKey, contactPubkey, oldestLoadedSeq) {
    const raw = await db.table('chatSyncState').get([ownerPubkey, contactPubkey]);
    const merged = { ...(raw ? fromEncryptedRow(raw, dbKey) : {}), ownerPubkey, chatId: contactPubkey, oldestLoadedSeq };
    await db.table('chatSyncState').put(toEncryptedRow(merged, CHAT_SYNC_STATE_PLAINTEXT_FIELDS, dbKey));
}
