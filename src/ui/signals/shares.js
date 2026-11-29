// Мост между domain/files/share.js и UI — сторона ВЛАДЕЛЬЦА доли (CONTRACTS.md,
// этап 53 И6, задача 6.7). label()/treeState — переиспользуют files.js (тот
// же принцип, что mounts.js), publish — параметром снаружи (тот же принцип,
// что files.js's initFiles — тестируемость без реальной сети).
import { signal, computed } from "@preact/signals";
import { treeState, label as filesLabel } from "./files.js";
import { share, revoke, revokeAll, resyncShare } from "../../domain/files/share.js";
import { listShareGrantees, listShareGranteeRows } from "../../domain/files/store.js";
import { db } from "../../core/store/database.js";

// Кому открыта каждая СВОЯ папка: nodeId -> [{pubkey, sharedAt}] (sharedAt, мс, — у старых записей null).
// Только папки, где читатели есть: запись files_shares переживает отзыв всех, но «Я делюсь» её не показывает.
// Источник для вкладки «Я делюсь», подписи «👥 ник» в «Моих файлах» и листа «Доступ».
export const shareGrantees = signal(new Map());

// Какие узлы СВОЕГО дерева расшарены (хотя бы одному читателю) — для бейджа
// в списке файлов. Прямые гранты, БЕЗ наследования.
export const sharedNodeIds = computed(() => new Set(shareGrantees.value.keys()));

function setGrantees(nodeId, rows) {
	const next = new Map(shareGrantees.value);
	if (rows.length > 0) next.set(nodeId, rows);
	else next.delete(nodeId);
	shareGrantees.value = next;
}

export async function refreshShareGrantees(ownerPubkey, nodeId) {
	const rows = await listShareGranteeRows(ownerPubkey, nodeId);
	setGrantees(nodeId, rows);
	return rows;
}

export async function initShares(ownerPubkey) {
	const shareRows = await db.table("files_shares").where("ownerPubkey").equals(ownerPubkey).toArray();
	const next = new Map();
	for (const row of shareRows) {
		const rows = await listShareGranteeRows(ownerPubkey, row.nodeId);
		if (rows.length > 0) next.set(row.nodeId, rows);
	}
	shareGrantees.value = next;
}

export async function shareFolder(ownerPubkey, ownerPrivKey, dbKey, nodeId, pubkeys, publish, opts) {
	const result = await share(ownerPubkey, ownerPrivKey, dbKey, treeState.value, nodeId, pubkeys, await filesLabel(ownerPubkey), publish, opts);
	if (!(result instanceof Error)) await refreshShareGrantees(ownerPubkey, nodeId);
	return result;
}

// Передать читателям то, что владелец добавил/удалил в папке после выдачи доступа (до живой синхронизации).
export async function resyncShareFolder(ownerPubkey, ownerPrivKey, dbKey, nodeId, publish, opts) {
	return resyncShare(ownerPubkey, ownerPrivKey, dbKey, treeState.value, nodeId, await filesLabel(ownerPubkey), publish, opts);
}

export async function revokeAccess(ownerPubkey, ownerPrivKey, dbKey, nodeId, pubkey, publish) {
	const folderName = treeState.value.nodes.get(nodeId)?.name?.value;
	await revoke(ownerPubkey, ownerPrivKey, dbKey, nodeId, pubkey, publish, folderName);
	await refreshShareGrantees(ownerPubkey, nodeId);
}

export async function closeAccessForAll(ownerPubkey, ownerPrivKey, dbKey, nodeId, publish) {
	const n = await revokeAll(ownerPubkey, ownerPrivKey, dbKey, nodeId, publish);
	await refreshShareGrantees(ownerPubkey, nodeId);
	return n;
}

export async function listGrantees(ownerPubkey, nodeId) {
	return listShareGrantees(ownerPubkey, nodeId);
}

// Строки вкладки «Я делюсь»: живые папки своего дерева, у которых есть читатели. «с дата» — самая ранняя
// известная выдача (у старых записей даты нет — тогда null, UI дату не пишет). Свежие выдачи — выше.
export function mySharesList(granteesMap, nodes) {
	const out = [];
	for (const [nodeId, rows] of granteesMap) {
		const node = nodes?.get?.(nodeId);
		if (!node || node.status === "purged") continue;
		const dates = rows.map((r) => r.sharedAt).filter((v) => typeof v === "number");
		out.push({ nodeId, name: node.displayName ?? "", grantees: rows, since: dates.length ? Math.min(...dates) : null, latest: dates.length ? Math.max(...dates) : null });
	}
	out.sort((a, b) => (b.latest ?? 0) - (a.latest ?? 0) || a.name.localeCompare(b.name));
	return out;
}
