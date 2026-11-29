// Срок и «сделано» опубликованного поста уезжают повторной публикацией kind 30061
// (см. post.js syncPostFields). Черновик на реле не выкладываем: отдельное
// replaceable-событие себе, как черновик чата. Конфликт двух устройств — LWW
// по created_at, при равенстве меньший id (так же strfry и kind 30071).
// Проигравший набор полей целиком заменяется победившим: срок и «сделано»
// едут одним событием, по отдельности не сливаются.
import { db } from "../../core/store/database.js";
import { sign } from "../../core/crypto/sign.js";
import { getPublicKey } from "../../core/crypto/keys.js";
import { encrypt as nip44Encrypt, decrypt as nip44Decrypt } from "../../core/crypto/nip44.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { deriveMasterSecret, opaqueDTag } from "../../core/crypto/derivation.js";
import { lwwWinner, pickLatest } from "../../core/sync/lww.js";
import { KIND_POST_MARKER } from "../events/kinds.js";
import { DomainError } from "../errors.js";

export function postMarkerDTag(privKey, postId) {
	return opaqueDTag(deriveMasterSecret(privKey), KIND_POST_MARKER, postId);
}

export function buildPostMarkerEvent(privKey, { postId, dueAt, done }, createdAt = Math.floor(Date.now() / 1000)) {
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	const content = nip44Encrypt(JSON.stringify({ postId, dueAt: dueAt ?? null, done: done ?? null }), privKey, ownPubHex);
	return sign({ kind: KIND_POST_MARKER, tags: [["d", postMarkerDTag(privKey, postId)]], content, created_at: createdAt }, privKey);
}

export function parsePostMarkerEvent(event, privKey) {
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	const parsed = JSON.parse(nip44Decrypt(event.content, privKey, event.pubkey || ownPubHex));
	if (!parsed.postId) throw new Error("маркер поста без postId");
	return { postId: parsed.postId, dueAt: parsed.dueAt ?? null, done: parsed.done ?? null };
}

function markerWins(event, stored) {
	if (!stored || stored.createdAt === undefined || stored.createdAt === null || !stored.eventId) return true;
	if (stored.createdAt > event.created_at) return false;
	if (stored.createdAt < event.created_at) return true;
	return (
		lwwWinner({ created_at: event.created_at, id: event.id }, { created_at: stored.createdAt, id: stored.eventId }).id === event.id
	);
}

export async function foldPostMarker(ownerPubkey, dbKey, event, privKey) {
	const { postId, dueAt, done } = parsePostMarkerEvent(event, privKey);
	const stored = await db.table("postMarkers").get([ownerPubkey, postId]);
	if (!markerWins(event, stored)) return false;
	await db.table("postMarkers").put({
		ownerPubkey,
		postId,
		dueAt,
		done,
		createdAt: event.created_at,
		eventId: event.id,
	});
	const raw = await db.table("posts").get([ownerPubkey, postId]);
	if (!raw || raw.deleted) return true;
	// Более новый kind 30061 уже увёз свои due/done — не откатывать его маркером старше.
	if (typeof raw.lastEventCreatedAt === "number" && raw.lastEventCreatedAt > event.created_at) return true;
	await db.table("posts").update([ownerPubkey, postId], { dueAt, done });
	return true;
}

// Уже сохранённый маркер накладывается на строку поста, если он не старше
// последней ревизии 30061. Вызывается и когда строка появилась позже маркера.
export async function applyStoredPostMarker(ownerPubkey, postId) {
	const marker = await db.table("postMarkers").get([ownerPubkey, postId]);
	if (!marker) return false;
	const raw = await db.table("posts").get([ownerPubkey, postId]);
	if (!raw || raw.deleted) return false;
	if (typeof raw.lastEventCreatedAt === "number" && raw.lastEventCreatedAt > marker.createdAt) return false;
	await db.table("posts").update([ownerPubkey, postId], { dueAt: marker.dueAt, done: marker.done });
	return true;
}

export async function publishPostMarker(ownerPubkey, privKey, dbKey, postId, publish, fields) {
	const raw = await db.table("posts").get([ownerPubkey, postId]);
	if (!raw) throw new DomainError("пост не найден", "errors.postNotFound");
	const dueAt = fields && Object.prototype.hasOwnProperty.call(fields, "dueAt") ? fields.dueAt : (raw.dueAt ?? null);
	const done = fields && Object.prototype.hasOwnProperty.call(fields, "done") ? fields.done : (raw.done ?? null);
	const localDue = raw.dueAt ?? null;
	const localDone = raw.done ?? null;
	const stored = await db.table("postMarkers").get([ownerPubkey, postId]);
	const now = Math.floor(Date.now() / 1000);
	const createdAt = typeof stored?.createdAt === "number" ? Math.max(now, stored.createdAt + 1) : now;
	const event = buildPostMarkerEvent(privKey, { postId, dueAt, done }, createdAt);
	await foldPostMarker(ownerPubkey, dbKey, event, privKey);
	const result = await publish(event);
	if (!result?.ok) {
		await db.table("posts").update([ownerPubkey, postId], { dueAt: localDue, done: localDone });
		if (result?.reason) throw new Error(result.reason);
		throw new DomainError("relay отклонил публикацию", "errors.relayRejected");
	}
	await db.table("posts").update([ownerPubkey, postId], {
		dueAt: localDue,
		done: localDone,
		syncedDueAt: dueAt,
		syncedDone: done,
		dueRejected: localDue !== dueAt,
		doneRejected: localDone !== done,
	});
	return event;
}

export async function rebuildPostMarkers(ownerPubkey, privKey, dbKey) {
	const events = await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, KIND_POST_MARKER]).toArray();
	const byPost = new Map();
	for (const event of events) {
		let postId;
		try {
			postId = parsePostMarkerEvent(event, privKey).postId;
		} catch {
			continue;
		}
		const group = byPost.get(postId) ?? [];
		group.push(event);
		byPost.set(postId, group);
	}
	for (const group of byPost.values()) {
		await foldPostMarker(ownerPubkey, dbKey, pickLatest(group), privKey);
	}
}
