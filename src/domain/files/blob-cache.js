// Кэш шифротекста крипто-чанков в Dexie files_blobs (TZ-ORIGIN-MEDIA слой C).
// Не plaintext: lock() не чистит. Wipe — account-deletion (таблица уже в списке).
import { db } from "../../core/store/database.js";

export const FILES_BLOBS_BUDGET_BYTES = 400 * 1024 * 1024;

let ownerPubkey = null;

export function setFilesBlobsOwner(pubkey) {
	ownerPubkey = pubkey || null;
}

export function getFilesBlobsOwner() {
	return ownerPubkey;
}

// Отправитель только что залил файл — его шифротекст уже в руках. Раньше
// собственный пузырь отправителя тут же качал всё обратно (замер 2026-10-21:
// 11,5 МБ видео за 3,6 с сразу после отправки, плюс картинка и голосовое).
// seedCipherChunks кладёт чанки в тот же постоянный кэш, что и чтение с
// Blossom; чтение, пришедшее во время записи, ждёт её (pendingSeeds), а не
// уходит в сеть. Файлы крупнее SEED_MAX_BYTES не кладутся: вытеснили бы кэш.
export const SEED_MAX_BYTES = 64 * 1024 * 1024;
const pendingSeeds = new Map(); // digest -> Promise

// parts — шифротекст по чанкам, по порядку: Blob или Uint8Array.
export function seedCipherChunks(digest, parts) {
	if (!ownerPubkey || !digest || !Array.isArray(parts) || parts.length === 0) return Promise.resolve(false);
	const total = parts.reduce((sum, part) => sum + (part?.size ?? part?.length ?? 0), 0);
	if (total > SEED_MAX_BYTES) return Promise.resolve(false);
	const owner = ownerPubkey;
	const promise = (async () => {
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			const bytes = part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer());
			if (ownerPubkey !== owner) return false; // вышли из аккаунта посреди записи
			await putCachedCipherChunk(digest, i, bytes);
		}
		return true;
	})()
		.catch(() => false)
		.finally(() => {
			if (pendingSeeds.get(digest) === promise) pendingSeeds.delete(digest);
		});
	pendingSeeds.set(digest, promise);
	return promise;
}

export async function getCachedCipherChunk(digest, chunkIndex) {
	if (!ownerPubkey) return undefined;
	const pending = pendingSeeds.get(digest);
	if (pending) await pending;
	const row = await db.table("files_blobs").get([ownerPubkey, digest, chunkIndex]);
	if (!row) return undefined;
	db.table("files_blobs").update([ownerPubkey, digest, chunkIndex], { lastAccess: Date.now() }).catch(() => {});
	return row.ciphertext instanceof Uint8Array ? row.ciphertext : new Uint8Array(row.ciphertext);
}

// Плеер не ждёт IDB: запись в фоне. Вытеснение — с задержкой, не на каждый чанк.
let evictTimer = null;

export function putCachedCipherChunk(digest, chunkIndex, ciphertext) {
	if (!ownerPubkey) return;
	const byteLength = ciphertext.length;
	if (byteLength > FILES_BLOBS_BUDGET_BYTES) return;
	const owner = ownerPubkey;
	const row = {
		ownerPubkey: owner,
		digest,
		chunkIndex,
		ciphertext,
		byteLength,
		lastAccess: Date.now(),
	};
	return db
		.table("files_blobs")
		.put(row)
		.then(() => scheduleEvict(owner))
		.catch(() => {});
}

function scheduleEvict(owner) {
	if (evictTimer) return;
	evictTimer = setTimeout(() => {
		evictTimer = null;
		evictFilesBlobsIfNeeded(owner, 0).catch(() => {});
	}, 500);
}

export async function evictFilesBlobsIfNeeded(owner, incomingBytes = 0, budgetBytes = FILES_BLOBS_BUDGET_BYTES) {
	let rows = await db.table("files_blobs").where("ownerPubkey").equals(owner).toArray();
	let total = rows.reduce((sum, r) => sum + (r.byteLength || 0), 0);
	if (total + incomingBytes <= budgetBytes) return;
	rows.sort((a, b) => (a.lastAccess || 0) - (b.lastAccess || 0));
	const toDelete = [];
	for (const r of rows) {
		if (total + incomingBytes <= budgetBytes) break;
		toDelete.push([r.ownerPubkey, r.digest, r.chunkIndex]);
		total -= r.byteLength || 0;
	}
	if (toDelete.length > 0) await db.table("files_blobs").bulkDelete(toDelete);
}
