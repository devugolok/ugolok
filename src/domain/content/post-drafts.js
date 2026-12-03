// Черновики формы поста ("new:<channelId>" и "edit:<postId>"). Текст и заголовок
// шифруются dbKey. Между устройствами — replaceable kind 30081 себе (NIP-44),
// как черновик чата. Конфликт: больший created_at, при равенстве меньший id.
// Локальные миллисекунды updatedAt в сравнении не участвуют. Несинхронизированная
// правка другого устройства теряется, когда приходит более новое событие.
// Без dbKey ничего не пишется и не читается.
import { db } from "../../core/store/database.js";
import { sign } from "../../core/crypto/sign.js";
import { getPublicKey } from "../../core/crypto/keys.js";
import { encrypt as nip44Encrypt, decrypt as nip44Decrypt } from "../../core/crypto/nip44.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { toEncryptedRow, fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { POST_DRAFTS_PLAINTEXT_FIELDS } from "../../core/store/table-fields.js";
import { deriveMasterSecret, opaqueDTag } from "../../core/crypto/derivation.js";
import { lwwWinner, pickLatest } from "../../core/sync/lww.js";
import { KIND_POST_DRAFT } from "../events/kinds.js";
import { DomainError } from "../errors.js";

const TABLE = "postDrafts";

export function newPostDraftKey(channelId) {
	return "new:" + channelId;
}

export function editPostDraftKey(postId) {
	return "edit:" + postId;
}

export function postDraftDTag(privKey, key) {
	return opaqueDTag(deriveMasterSecret(privKey), KIND_POST_DRAFT, key);
}

export function buildPostDraftEvent(privKey, { key, text, title }, createdAt = Math.floor(Date.now() / 1000)) {
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	const content = nip44Encrypt(JSON.stringify({ key, text: text ?? "", title: title ?? "" }), privKey, ownPubHex);
	return sign({ kind: KIND_POST_DRAFT, tags: [["d", postDraftDTag(privKey, key)]], content, created_at: createdAt }, privKey);
}

export function parsePostDraftEvent(event, privKey) {
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	const parsed = JSON.parse(nip44Decrypt(event.content, privKey, event.pubkey || ownPubHex));
	if (!parsed.key) throw new Error("черновик поста без ключа");
	return { key: parsed.key, text: parsed.text ?? "", title: parsed.title ?? "" };
}

function draftWins(event, stored) {
	if (!stored || stored.eventCreatedAt === undefined || stored.eventCreatedAt === null || !stored.eventId) return true;
	if (stored.eventCreatedAt > event.created_at) return false;
	if (stored.eventCreatedAt < event.created_at) return true;
	return lwwWinner({ created_at: event.created_at, id: event.id }, { created_at: stored.eventCreatedAt, id: stored.eventId }).id === event.id;
}

async function nextDraftCreatedAt(ownerPubkey, dbKey, key) {
	const raw = await db.table(TABLE).get([ownerPubkey, key]);
	const prev = raw ? fromEncryptedRow(raw, dbKey) : {};
	const now = Math.floor(Date.now() / 1000);
	if (typeof prev.eventCreatedAt !== "number") return now;
	return Math.max(now, prev.eventCreatedAt + 1);
}

async function publishOk(publish, event) {
	const result = await publish(event);
	if (!result?.ok) {
		if (result?.reason) throw new Error(result.reason);
		throw new DomainError("relay отклонил публикацию", "errors.relayRejected");
	}
}

export async function foldPostDraft(ownerPubkey, dbKey, event, privKey) {
	const parsed = parsePostDraftEvent(event, privKey);
	const raw = await db.table(TABLE).get([ownerPubkey, parsed.key]);
	const stored = raw ? fromEncryptedRow(raw, dbKey) : null;
	if (!draftWins(event, stored)) return false;
	if (!parsed.text && !parsed.title) {
		if (raw) await db.table(TABLE).delete([ownerPubkey, parsed.key]);
		return true;
	}
	await db.table(TABLE).put(
		toEncryptedRow(
			{
				ownerPubkey,
				key: parsed.key,
				text: parsed.text,
				title: parsed.title,
				updatedAt: event.created_at * 1000,
				eventCreatedAt: event.created_at,
				eventId: event.id,
			},
			POST_DRAFTS_PLAINTEXT_FIELDS,
			dbKey,
		),
	);
	return true;
}

// -> { text, title, updatedAt } | null
export async function getPostDraft(ownerPubkey, dbKey, key) {
	if (!ownerPubkey || !dbKey || !key) return null;
	const raw = await db.table(TABLE).get([ownerPubkey, key]);
	if (!raw) return null;
	const row = fromEncryptedRow(raw, dbKey);
	return { text: row.text ?? "", title: row.title ?? "", updatedAt: row.updatedAt ?? 0 };
}

// sync — необязательный 6-й аргумент { privKey, publish, dbKey }. Пятый по-прежнему now.
// Локальная запись раньше публикации. Пустой текст и заголовок в событии стирают строку.
export async function savePostDraft(ownerPubkey, dbKey, key, { text, title }, now = Date.now(), sync = null) {
	if (!ownerPubkey || !dbKey || !key) return;
	if (sync?.privKey && typeof sync.publish === "function") {
		const event = buildPostDraftEvent(sync.privKey, { key, text: text ?? "", title: title ?? "" }, await nextDraftCreatedAt(ownerPubkey, dbKey, key));
		await foldPostDraft(ownerPubkey, dbKey, event, sync.privKey);
		await publishOk(sync.publish, event);
		return;
	}
	const existing = await db.table(TABLE).get([ownerPubkey, key]);
	const prev = existing ? fromEncryptedRow(existing, dbKey) : {};
	const row = {
		ownerPubkey,
		key,
		text: text ?? "",
		title: title ?? "",
		updatedAt: now,
		eventCreatedAt: prev.eventCreatedAt,
		eventId: prev.eventId,
	};
	await db.table(TABLE).put(toEncryptedRow(row, POST_DRAFTS_PLAINTEXT_FIELDS, dbKey));
}

export async function clearPostDraft(ownerPubkey, key, sync = null) {
	if (!ownerPubkey || !key) return;
	if (sync?.privKey && sync?.dbKey && typeof sync.publish === "function") {
		const event = buildPostDraftEvent(sync.privKey, { key, text: "", title: "" }, await nextDraftCreatedAt(ownerPubkey, sync.dbKey, key));
		await foldPostDraft(ownerPubkey, sync.dbKey, event, sync.privKey);
		await publishOk(sync.publish, event);
		return;
	}
	await db.table(TABLE).delete([ownerPubkey, key]);
}

export async function rebuildPostDrafts(ownerPubkey, privKey, dbKey) {
	const events = await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, KIND_POST_DRAFT]).toArray();
	const byKey = new Map();
	for (const event of events) {
		let key;
		try {
			key = parsePostDraftEvent(event, privKey).key;
		} catch {
			continue;
		}
		const group = byKey.get(key) ?? [];
		group.push(event);
		byKey.set(key, group);
	}
	for (const group of byKey.values()) {
		await foldPostDraft(ownerPubkey, dbKey, pickLatest(group), privKey);
	}
}
