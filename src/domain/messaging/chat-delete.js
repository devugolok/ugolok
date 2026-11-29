import { bytesToHex } from "@noble/hashes/utils.js";
import { db } from "../../core/store/database.js";
import { fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { withGroupLock } from "../../core/store/mls-lock.js";
import { computeGroupId, bumpChatGeneration } from "./chat.js";
import { putChatTombstone } from "./chat-tombstone.js";

// «Удалить переписку навсегда» стирает её на этом устройстве: сообщения, MLS-группа (ключи),
// черновик и курсоры чтения, очередь неотправленного, запись в списке чатов. Собеседник
// ничего не узнаёт. Другие свои устройства узнают по зашифрованному себе событию надгробий
// (chat-tombstone-sync.js) — его публикует вызывающий, не эта функция.
//
// «Навсегда» обеспечивает надгробие (chat-tombstone.js): всё, что относится к переписке и
// создано не позже deletedAt, при перезапуске игнорируется (Welcome, kind 445, зеркало 446).
// Поколение разговора увеличивается: если позже я сам напишу этому человеку, новый Welcome
// заменит группу у собеседника (иначе тот отбросил бы его как дубль старой).
//
// Надгробие пишется ПЕРВЫМ, до стирания данных: пока идёт удаление, входящее событие уже
// не сможет вернуть только что стёртое.
export async function deleteChatForever(ownerPubkey, dbKey, contactPubkey, nowSec = Math.floor(Date.now() / 1000)) {
	const groupIdHex = bytesToHex(computeGroupId(ownerPubkey, contactPubkey));

	const activityRaw = await db.table("chatActivity").get([ownerPubkey, contactPubkey]);
	const lastKnownAt = activityRaw ? Number(fromEncryptedRow(activityRaw, dbKey).lastAt) || 0 : 0;
	// Момент удаления, не время последнего сообщения. Зеркало и старый Welcome
	// часто носят created_at позже sentAt: надгробие по lastAt их пропускало,
	// и удалённый чат или приглашение возвращались с релея. Одни часы новее
	// удаления разговор не начинают: Welcome должен быть выше пола поколения.
	const deletedAt = Math.max(lastKnownAt, nowSec);

	// Сначала пол поколения, потом надгробие с этим полом: Welcome старой группы
	// (добавление устройства, повтор с релея) новее по часам, но не новее пола.
	const generation = await bumpChatGeneration(ownerPubkey, contactPubkey);
	await putChatTombstone({ ownerPubkey, contactPubkey, groupId: groupIdHex, deletedAt, generation });

	await withGroupLock(ownerPubkey, groupIdHex, async () => {
		await db.table("messages").where("[ownerPubkey+chatId]").equals([ownerPubkey, contactPubkey]).delete();
		await db.table("mlsGroups").delete([ownerPubkey, groupIdHex]);
		await db.table("chatActivity").delete([ownerPubkey, contactPubkey]);
		await db.table("chatSyncState").delete([ownerPubkey, contactPubkey]);
		await db.table("pendingOutgoingMessages").where("[ownerPubkey+contactPubkey]").equals([ownerPubkey, contactPubkey]).delete();
		await db.table("peerCursors").delete([ownerPubkey, contactPubkey]);
		await db.table("peerPresence").delete([ownerPubkey, contactPubkey]);
		await db.table("knownContactDevices").where("[ownerPubkey+contactPubkey]").equals([ownerPubkey, contactPubkey]).delete();
	});
	// Заявка «незнакомец хочет написать» живёт отдельно от чата. После удаления
	// переписки старый Welcome снова рисовал Принять / Начать заново / Отклонить.
	await db.table("inboxRequests").delete([ownerPubkey, contactPubkey]);

	return { groupIdHex, deletedAt };
}
