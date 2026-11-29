import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { db } from "../store/database.js";
import { oneShotRequest } from "../transport/deadline.js";
import { pullHistoryPages } from "./history-page.js";

// Короткий ключ потока: список групп или топиков в первичный ключ целиком не кладём.
export function historyStreamKey(prefix, parts) {
	const body = [...parts].map(String).sort().join("\n");
	return prefix + ":" + bytesToHex(sha256(utf8ToBytes(body))).slice(0, 32);
}

// Один проход назад по фильтру. Курсор в historyCursor: exhausted — хвост дочитан,
// until — с какого created_at продолжить в следующий раз. Повтор безопасен:
// получатель идемпотентен, граница until включительная.
export async function backfillHistory({ connection, ownerPubkey, stream, filter, verifyBatch, onPage, pageSize, maxPages, throwOnFirstError = false, timeoutMs = 10000 }) {
	if (!connection || !ownerPubkey || !stream) return { exhausted: false, pages: 0, count: 0 };
	const existing = await db.table("historyCursor").get([ownerPubkey, stream]);
	if (existing?.exhausted) return { exhausted: true, pages: 0, count: 0 };
	const result = await pullHistoryPages((pageFilter) => oneShotRequest(connection, [pageFilter], { timeoutMs, verifyBatch }), filter, {
		pageSize,
		maxPages,
		initialUntil: existing?.until,
		throwOnFirstError,
		onPage,
	});
	await db.table("historyCursor").put({
		ownerPubkey,
		stream,
		until: result.until ?? existing?.until ?? null,
		exhausted: result.exhausted === true,
	});
	return result;
}
