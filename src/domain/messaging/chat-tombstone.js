import { db } from "../../core/store/database.js";

// «Надгробие» удалённой переписки (db.version(40)). Чистые чтения/запись таблицы —
// без импортов из chat.js, чтобы chat.js и transport.js могли спрашивать «это событие
// старше удаления?», не порождая циклических зависимостей.
//
// deletedAt — секунды. Событие с createdAt <= deletedAt относится к уже удалённой
// переписке и игнорируется; более свежее (собеседник начал разговор заново, либо я сам
// написал) проходит как обычно.

export async function getChatTombstone(ownerPubkey, contactPubkey) {
	return (await db.table("chatTombstones").get([ownerPubkey, contactPubkey])) ?? null;
}

export async function getChatTombstoneByGroup(ownerPubkey, groupIdHex) {
	return (await db.table("chatTombstones").where("[ownerPubkey+groupId]").equals([ownerPubkey, groupIdHex]).first()) ?? null;
}

export function isCoveredByTombstone(tombstone, createdAt) {
	return !!tombstone && typeof createdAt === "number" && createdAt <= tombstone.deletedAt;
}

export async function isBeforeChatDeletion(ownerPubkey, contactPubkey, createdAt) {
	return isCoveredByTombstone(await getChatTombstone(ownerPubkey, contactPubkey), createdAt);
}

export async function isBeforeChatDeletionByGroup(ownerPubkey, groupIdHex, createdAt) {
	return isCoveredByTombstone(await getChatTombstoneByGroup(ownerPubkey, groupIdHex), createdAt);
}

export async function putChatTombstone({ ownerPubkey, contactPubkey, groupId, deletedAt, generation }) {
	const row = { ownerPubkey, contactPubkey, groupId, deletedAt };
	// Поколение на момент удаления. Welcome добавления устройства несёт старое
	// поколение, но created_at уже новее надгробия — без этого пола чат возвращается.
	if (Number.isInteger(generation) && generation > 0) row.generation = generation;
	await db.table("chatTombstones").put(row);
}

// null — переписка не удалена. Иначе пол: событие с поколением не выше пола
// принадлежит удалённой эпохе, даже если его created_at новее удаления.
export async function deletedChatFloor(ownerPubkey, contactPubkey) {
	const tomb = await getChatTombstone(ownerPubkey, contactPubkey);
	if (!tomb) return null;
	const genRow = await db.table("chatGeneration").get([ownerPubkey, contactPubkey]);
	return {
		tomb,
		floor: Math.max(Number(tomb.generation) || 0, Number(genRow?.generation) || 0),
	};
}

// true — этот Welcome не начинает разговор заново. Старое поколение, повторная
// доставка и добавление устройства в ту же группу чат не воскрешают.
// Надгробие без записанного поколения и без локального пола (чужое устройство,
// старая публикация) не отличает «начали заново» от добавления в старую группу:
// любой Welcome остаётся старой перепиской, пока этот человек сам не напишет.
export async function welcomeIsOldDeletedChat(ownerPubkey, contactPubkey, incomingGeneration = 0) {
	const info = await deletedChatFloor(ownerPubkey, contactPubkey);
	if (!info) return false;
	const recorded = Number(info.tomb.generation) || 0;
	if (recorded === 0 && info.floor === 0) return true;
	return (Number(incomingGeneration) || 0) <= info.floor;
}

// true — строка mlsGroups всё ещё та удалённая переписка. hasNewerMessage:
// человек сам написал после удаления, группу уже нельзя стирать.
export function groupIsOldDeletedChat(info, group, hasNewerMessage = false) {
	if (!info || hasNewerMessage) return false;
	const recorded = Number(info.tomb.generation) || 0;
	if (recorded === 0 && info.floor === 0) return true;
	const generation = Number(group?.generation) || 0;
	const installedAt = Number(group?.installedAt) || 0;
	if (generation > info.floor) return false;
	if (generation === info.floor && installedAt > info.tomb.deletedAt) return false;
	return true;
}

// Зеркало, переизданное после удаления, несёт новый created_at и старый sentAt.
// Без sentAt это не новое сообщение: старые клиенты его не ставили.
export function mirrorReopensDeletedChat(tomb, createdAt, sentAt) {
	if (!tomb) return true;
	if (typeof sentAt !== "number" || sentAt <= tomb.deletedAt) return false;
	if (typeof createdAt === "number" && createdAt <= tomb.deletedAt) return false;
	return true;
}

export function messageKeepsDeletedChat(info, sentAt) {
	if (!info) return true;
	return typeof sentAt === "number" && sentAt > info.tomb.deletedAt;
}
