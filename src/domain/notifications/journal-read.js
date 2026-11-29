// NAY-71. Прочитанность журнала раньше жила только локальным флагом read.
// На новом устройстве записи рождаются заново (новый id) и все непрочитанные.
// На аккаунт — одно replaceable-событие kind 30079, зашифрованное себе:
// метка «прочитано до» (мс), курсоры чатов и каналов и короткий набор
// исключений. На миллионе событий это одно число, не список id.
import { db } from "../../core/store/database.js";
import { sign } from "../../core/crypto/sign.js";
import { getPublicKey } from "../../core/crypto/keys.js";
import { encrypt as nip44Encrypt, decrypt as nip44Decrypt } from "../../core/crypto/nip44.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { deriveMasterSecret, opaqueDTag } from "../../core/crypto/derivation.js";
import { pickLatest } from "../../core/sync/lww.js";
import { publishDurably } from "../../core/store/outbox.js";
import { toEncryptedRow, fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { JOURNAL_READ_CURSOR_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";
import { KIND_JOURNAL_READ } from "../events/kinds.js";

const KEY_CAP = 128;
const LOGICAL_KEY = "journal";

export function emptyJournalCursor() {
	return { readUntil: 0, chats: {}, channels: {}, keys: [], updatedAt: 0 };
}

function dTag(privKey) {
	return opaqueDTag(deriveMasterSecret(privKey), KIND_JOURNAL_READ, LOGICAL_KEY);
}

// Стабильный ключ записи между устройствами. id журнала — случайный UUID
// и на другом устройстве другой. dedupKey уже общий (inbox:<pubkey>).
export function journalEntryKey(entry) {
	if (entry?.dedupKey) return `d:${entry.dedupKey}`;
	const at = entry?.occurredAt ?? entry?.createdAt ?? 0;
	const nav = entry?.navTarget == null ? "" : JSON.stringify(entry.navTarget);
	return `e:${entry?.category ?? ""}:${at}:${entry?.titleKey ?? ""}:${nav}`;
}

function keyTime(key) {
	if (typeof key !== "string" || !key.startsWith("e:")) return null;
	const n = Number(key.split(":")[2]);
	return Number.isFinite(n) ? n : null;
}

export function entryCoveredByCursor(cursor, entry) {
	if (!cursor || !entry) return false;
	const at = entry.occurredAt ?? entry.createdAt ?? 0;
	if (at <= (cursor.readUntil ?? 0)) return true;
	const key = journalEntryKey(entry);
	if (Array.isArray(cursor.keys) && cursor.keys.includes(key)) return true;
	const nav = entry.navTarget;
	if (entry.category === "messages" && nav?.screen === "messages" && nav.contactPubkey && (cursor.chats?.[nav.contactPubkey] ?? 0) >= at) return true;
	if (nav?.screen === "channels" && nav.channelId && nav.subTab !== "moderation" && (cursor.channels?.[nav.channelId] ?? 0) >= at) return true;
	return false;
}

// Лишние ключи, которые уже покрыты меткой «прочитано до», выбрасываются.
// Если исключений больше 128, метка двигается вперёд на самые старые и
// снова накрывает их одним числом. Без времени (dedup) остаются как есть,
// но потолок 128 всё равно держится.
export function compactJournalCursor(cursor) {
	const c = emptyJournalCursor();
	c.readUntil = Number.isFinite(cursor?.readUntil) ? cursor.readUntil : 0;
	c.updatedAt = Number.isFinite(cursor?.updatedAt) ? cursor.updatedAt : 0;
	if (cursor?.chats && typeof cursor.chats === "object") {
		for (const [k, v] of Object.entries(cursor.chats)) {
			if (typeof k === "string" && Number.isFinite(v)) c.chats[k] = v;
		}
	}
	if (cursor?.channels && typeof cursor.channels === "object") {
		for (const [k, v] of Object.entries(cursor.channels)) {
			if (typeof k === "string" && Number.isFinite(v)) c.channels[k] = v;
		}
	}
	const seen = new Set();
	for (const key of Array.isArray(cursor?.keys) ? cursor.keys : []) {
		if (typeof key !== "string" || seen.has(key)) continue;
		const t = keyTime(key);
		if (t !== null && t <= c.readUntil) continue;
		seen.add(key);
		c.keys.push(key);
	}
	if (c.keys.length > KEY_CAP) {
		const timed = c.keys.map((k) => ({ k, t: keyTime(k) })).filter((x) => x.t !== null).sort((a, b) => a.t - b.t);
		const overflow = c.keys.length - KEY_CAP;
		if (timed.length >= overflow) {
			c.readUntil = Math.max(c.readUntil, timed[overflow - 1].t);
			c.keys = c.keys.filter((k) => {
				const t = keyTime(k);
				return t === null || t > c.readUntil;
			});
		}
	}
	if (c.keys.length > KEY_CAP) c.keys = c.keys.slice(0, KEY_CAP);
	return c;
}

export function buildJournalReadEvent(privKey, cursor, createdAt = Math.floor(Date.now() / 1000)) {
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	const content = nip44Encrypt(JSON.stringify(compactJournalCursor(cursor)), privKey, ownPubHex);
	return sign({ kind: KIND_JOURNAL_READ, content, tags: [["d", dTag(privKey)]], created_at: createdAt }, privKey);
}

export function parseJournalReadEvent(event, privKey) {
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	const plaintext = nip44Decrypt(event.content, privKey, event.pubkey || ownPubHex);
	return compactJournalCursor(JSON.parse(plaintext));
}

async function loadLocalCursor(ownerPubkey, dbKey) {
	const row = await db.table("journalReadCursor").get(ownerPubkey);
	if (!row) return emptyJournalCursor();
	try {
		return compactJournalCursor(fromEncryptedRow(row, dbKey));
	} catch {
		return emptyJournalCursor();
	}
}

async function saveLocalCursor(ownerPubkey, dbKey, cursor) {
	const next = compactJournalCursor(cursor);
	await db.table("journalReadCursor").put(toEncryptedRow({ ownerPubkey, ...next }, JOURNAL_READ_CURSOR_PLAINTEXT_FIELDS, dbKey));
	return next;
}

export async function journalEntryIsCovered(ownerPubkey, dbKey, entry) {
	return entryCoveredByCursor(await loadLocalCursor(ownerPubkey, dbKey), entry);
}

// Только в сторону «прочитано». Снять прочитанность курсор не умеет:
// иначе более старая копия снова зажигала бы уже разобранный журнал.
export async function paintJournalRead(ownerPubkey, dbKey, cursor) {
	const rows = await db.table("journalEntries").where("owner").equals(ownerPubkey).toArray();
	for (const row of rows) {
		if (row.read) continue;
		let entry;
		try {
			entry = fromEncryptedRow(row, dbKey);
		} catch {
			continue;
		}
		if (!entryCoveredByCursor(cursor, entry)) continue;
		await db.table("journalEntries").update(row.id, { read: true });
	}
}

async function commitCursor(ownerPubkey, privKey, dbKey, cursor, publish) {
	const next = await saveLocalCursor(ownerPubkey, dbKey, { ...cursor, updatedAt: Date.now() });
	await paintJournalRead(ownerPubkey, dbKey, next);
	if (privKey && publish) {
		try {
			await publishDurably(buildJournalReadEvent(privKey, next), publish, dbKey);
		} catch {
			// локальная копия уже записана; сеть догонит следующим разом
		}
	}
	return next;
}

export async function markJournalReadAll(ownerPubkey, privKey, dbKey, publish) {
	const rows = await db.table("journalEntries").where("owner").equals(ownerPubkey).toArray();
	let maxAt = Date.now();
	for (const row of rows) {
		let entry;
		try {
			entry = fromEncryptedRow(row, dbKey);
		} catch {
			continue;
		}
		const at = entry.occurredAt ?? entry.createdAt ?? 0;
		if (at > maxAt) maxAt = at;
	}
	return commitCursor(ownerPubkey, privKey, dbKey, { readUntil: maxAt, chats: {}, channels: {}, keys: [] }, publish);
}

export async function markJournalReadKey(ownerPubkey, privKey, dbKey, entry, publish) {
	const local = await loadLocalCursor(ownerPubkey, dbKey);
	return commitCursor(ownerPubkey, privKey, dbKey, { ...local, keys: [...local.keys, journalEntryKey(entry)] }, publish);
}

export async function markJournalReadChat(ownerPubkey, privKey, dbKey, contactPubkey, untilMs, publish) {
	const local = await loadLocalCursor(ownerPubkey, dbKey);
	const prev = local.chats[contactPubkey] ?? 0;
	return commitCursor(ownerPubkey, privKey, dbKey, { ...local, chats: { ...local.chats, [contactPubkey]: Math.max(prev, untilMs) } }, publish);
}

export async function markJournalReadChannel(ownerPubkey, privKey, dbKey, channelId, untilMs, publish) {
	const local = await loadLocalCursor(ownerPubkey, dbKey);
	const prev = local.channels[channelId] ?? 0;
	return commitCursor(ownerPubkey, privKey, dbKey, { ...local, channels: { ...local.channels, [channelId]: Math.max(prev, untilMs) } }, publish);
}

export async function markJournalReadDedup(ownerPubkey, privKey, dbKey, dedupKey, publish) {
	if (!dedupKey) return loadLocalCursor(ownerPubkey, dbKey);
	const local = await loadLocalCursor(ownerPubkey, dbKey);
	return commitCursor(ownerPubkey, privKey, dbKey, { ...local, keys: [...local.keys, `d:${dedupKey}`] }, publish);
}

// remoteEvents === undefined — брать то, что уже лежит в локальном кэше событий.
// Пустой массив значит «на реле смотрели, события нет»: локальный курсор не стираем.
// Одно число updatedAt: новее выигрывает. Пустой курсор (updatedAt 0) не пишем.
export async function rebuildJournalRead(ownerPubkey, privKey, dbKey, remoteEvents) {
	let events = remoteEvents;
	if (events === undefined) {
		events = await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, KIND_JOURNAL_READ]).toArray();
	}
	const local = await loadLocalCursor(ownerPubkey, dbKey);
	let remote = null;
	if (events.length > 0) {
		try {
			remote = parseJournalReadEvent(pickLatest(events), privKey);
		} catch {
			remote = null;
		}
	}
	const winner = remote && remote.updatedAt > local.updatedAt ? remote : local;
	if (winner.updatedAt > 0) {
		await saveLocalCursor(ownerPubkey, dbKey, winner);
		await paintJournalRead(ownerPubkey, dbKey, winner);
	}
	return winner;
}

// Одноразовый запрос к реле удался и там пусто, а на этом устройстве уже
// есть разобранные записи — тогда публикуем курсор с них. Если запрос не
// удался, эту функцию не вызывают: пустая публикация затёрла бы чужой курсор.
export function shouldBackfillJournalCursor(remoteKnown, remoteCount) {
	return remoteKnown === true && remoteCount === 0;
}

export async function backfillJournalReadCursor(ownerPubkey, privKey, dbKey, publish) {
	const local = await loadLocalCursor(ownerPubkey, dbKey);
	if (local.updatedAt > 0) return local;
	const rows = await db.table("journalEntries").where("owner").equals(ownerPubkey).toArray();
	const readEntries = [];
	for (const row of rows) {
		if (!row.read) continue;
		try {
			readEntries.push(fromEncryptedRow(row, dbKey));
		} catch {
			// битая строка не повод публиковать пустой курсор
		}
	}
	if (readEntries.length === 0) return local;
	const allRead = rows.every((row) => row.read);
	let cursor;
	if (allRead) {
		let maxAt = 0;
		for (const entry of readEntries) maxAt = Math.max(maxAt, entry.occurredAt ?? entry.createdAt ?? 0);
		cursor = { readUntil: maxAt, chats: {}, channels: {}, keys: [] };
	} else {
		cursor = { readUntil: 0, chats: {}, channels: {}, keys: readEntries.map(journalEntryKey) };
	}
	return commitCursor(ownerPubkey, privKey, dbKey, cursor, publish);
}
