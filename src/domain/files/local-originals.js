// Оригиналы только что загруженных файлов — для перезаливки в общую папку без скачивания обратно.
//
// Живой прогон 0.0.27 (прод, 2026-10-21): файл, закинутый с телефона в общую папку, появлялся у
// читателя через ~4 минуты. Перезаливка под ключ доли (share.js::reuploadUnderShareKey) сначала
// СКАЧИВАЛА весь файл обратно с сервера и расшифровывала его, хотя секундой раньше он лежал на
// устройстве. Здесь — ссылка на исходный File/Blob по адресу манифеста (сами байты не держим:
// File из выбора/перетаскивания читается с диска по требованию), с ограничением по числу и времени.
// Подлинность проверяет вызывающая сторона (verifyPlaintextAgainstManifest): не совпало — скачиваем
// по-старому. Нет записи (старый файл, файл из чата, перезапуск) — тоже по-старому.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { encryptChunk } from "./crypto.js";

export const LOCAL_ORIGINALS_MAX = 64;
export const LOCAL_ORIGINAL_TTL_MS = 30 * 60 * 1000;

const originals = new Map(); // blob (manifestDigest) -> { source, at }

export function rememberLocalOriginal(blob, source, now = Date.now()) {
	if (typeof blob !== "string" || !blob || !source || typeof source.arrayBuffer !== "function") return;
	originals.delete(blob);
	originals.set(blob, { source, at: now });
	while (originals.size > LOCAL_ORIGINALS_MAX) originals.delete(originals.keys().next().value);
}

export function forgetLocalOriginal(blob) {
	originals.delete(blob);
}

export function clearLocalOriginals() {
	originals.clear();
}

// Байты оригинала или null (нет записи, истекла, размер не тот, чтение не удалось).
export async function readLocalOriginal(blob, expectedSize, now = Date.now()) {
	const entry = originals.get(blob);
	if (!entry) return null;
	if (now - entry.at > LOCAL_ORIGINAL_TTL_MS) {
		originals.delete(blob);
		return null;
	}
	if (Number.isFinite(expectedSize) && entry.source.size !== expectedSize) return null;
	try {
		return new Uint8Array(await entry.source.arrayBuffer());
	} catch {
		originals.delete(blob); // файл на диске исчез/недоступен — больше не пробуем
		return null;
	}
}

// Тот ли это файл: шифруем каждый чанк ключом владельца (nonce детерминирован индексом) и сверяем
// дайджесты с манифестом. Совпало — байты те же, что лежат на сервере, до последнего бита.
export function verifyPlaintextAgainstManifest(plaintext, manifest, fileKey) {
	if (!plaintext || !manifest || !Array.isArray(manifest.chunks) || !(manifest.chunkSize > 0)) return false;
	if (plaintext.length !== manifest.size) return false;
	const count = manifest.chunks.length;
	if (count !== Math.max(1, Math.ceil(manifest.size / manifest.chunkSize))) return false;
	for (let i = 0; i < count; i++) {
		const chunk = plaintext.subarray(i * manifest.chunkSize, Math.min(manifest.size, (i + 1) * manifest.chunkSize));
		if (bytesToHex(sha256(encryptChunk(chunk, fileKey, i))) !== manifest.chunks[i]) return false;
	}
	return true;
}
