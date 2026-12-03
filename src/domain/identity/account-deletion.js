// Удаление аккаунта — пользователь: "должно быть максимально подчищено,
// насколько это вообще позволяет текущая архитектура". Два явных решения
// пользователя (не додуманы): (1) сетевая очистка — BEST-EFFORT, локальный
// вайп доводится до конца ВСЕГДА, даже если relay/Blossom недоступны;
// (2) подтверждение — повторный ввод логина+пароля (UI, не эта функция).
//
// Архитектурные пределы (описаны честно, не как баг):
// - уже ДОСТАВЛЕННЫЕ контактам сообщения/вложения не исчезают у них —
//   тот же принцип "нет отзыва после отправки", что и everywhere в проекте
//   (ключ вложения уехал вместе с сообщением, назад не забрать);
// - если тот же npub залогинен на ДРУГОМ устройстве — там ничего не
//   меняется (в keystore нет cross-device sync, удаление строго локальное
//   для этого устройства);
// - подписчики каналов, уже скачавшие себе посты/вложения, сохранят
//   локальную копию — kind-5 удаление (уже существующий deleteChannel())
//   чистит СТРУКТУРУ у них при получении, не то, что уже утекло на диск;
// - вложения ВНУТРИ уже отправленных сообщений/постов (не файлы из
//   личного дерева "Файлы" и не аватары каналов) НЕ удаляются с Blossom —
//   потребовало бы расшифровать КАЖДОЕ отправленное сообщение/пост ради
//   извлечения digest'а, сознательно вне периметра этого прохода.
import { db } from "../../core/store/database.js";
import { unregisterPushForAccount } from "../push/registration.js";
import { unregisterWebhookForAccount } from "../push/webhook.js";
import { buildProfileEvent } from "./profile.js";
import { getProfile } from "../../core/crypto/keystore.js";
import { listOwnedChannels, deleteChannel } from "../content/channel.js";
import { loadTreeState } from "../files/store.js";
import { contentBlobHashes, getManifest } from "../files/content.js";
import { deleteBlob } from "../files/blob.js";
import { buildMuteListEvent } from "../contacts/contacts.js";
import { buildDecisionsEvent, CONTACT_DECISIONS_KIND, CONTACT_DECISIONS_D } from "../contacts/decisions.js";
import { buildAddressableDeletionEvent } from "../events/handlers.js";

// Таблицы, owner-scoped полем "ownerPubkey" (этапы 25-53 — см. database.js).
const OWNER_PUBKEY_TABLES = [
	"messages",
	"channels",
	"channelKeys",
	"channelKeyMeta",
	"commentAllowlists",
	"posts",
	"comments",
	"channelMessages",
	"channelReaders",
	"channelReports",
	"channelIgnores",
	"bannedMembers",
	"uiSettings",
	"channelVisibilityGroups",
	"discoverySettings",
	"clock",
	"attachments",
	"ownKeyPackage",
	"mlsGroups",
	"chatSyncState",
	"channelSyncState",
	"knownDevices",
	"peerCursors",
	"peerPresence",
	"files_nodes",
	"files_mounts",
	"files_manifests",
	"files_blobs",
	"files_thumbs",
	"files_keys",
	"files_shares",
	"files_shareKeys",
	"files_shareGrantees",
	"files_shareRevocations",
	"files_mountKeys",
	"files_mount_nodes",
	"files_mount_file_meta",
	"uploads",
	"uploadBatches",
	"uploadSync",
	"uploadFreed",
	"postDrafts",
	"channelViewRevocations",
	"journalReadCursor",
];

// Таблицы, owner-scoped полем "owner" (легаси-именование, этапы 11-50 —
// contactRelationships вытесняет contacts/blockedContacts/contactRequests,
// но те остаются в схеме, могут содержать хвосты — чистим все).
const OWNER_TABLES = [
	"contacts",
	"blockedContacts",
	"groups",
	"permissions",
	"effectivePerms",
	"contactRequests",
	"inboxRequests",
	"contactRelationships",
	"journalEntries",
	"outgoingAcquaintanceRequests",
];

// НЕ трогаются намеренно (не пробел, честный выбор — см. комментарии database.js):
// deviceIdentity (метка ФИЗИЧЕСКОГО устройства, общая для всех identity на нём),
// discoveryProfiles (чужие публичные профили, не данные этого аккаунта),
// syncState (per-relay, не per-owner), outbox (не owner-scoped по индексу —
// оставшиеся ненаправленные записи безвредны, ссылаются на уже неактуальный
// приватный ключ и просто перестанут публиковаться).

// Best-effort — публикация нового kind 0 c пометкой в имени. Профиль НЕ
// кэшируется в IndexedDB у контактов (только in-memory signal + живая
// подписка, ui/signals/contacts.js) — обновление придёт само тем, у кого
// открыт чат, без отдельного протокола "аккаунт удалён".
//
// kind:0 replaceable — публикация нового события целиком заменяет старое
// на relay. Меняем только имя, поэтому about/picture берём из локального
// keystore и переносим как есть — иначе тем же путём, что и в
// ensureProfilePublished, безвозвратно стёрли бы био/аватар на relay.
async function tombstoneProfile(ownerPubkey, login, privKey, publish) {
	const current = await getProfile(ownerPubkey);
	const event = buildProfileEvent(privKey, {
		name: `${login} (удалённый аккаунт)`,
		about: current?.bio || undefined,
		picture: current?.avatarUrl || undefined,
	});
	await publish(event);
}

// Best-effort — существующий deleteChannel() публикует kind-5 (сами
// подписчики почистят у себя структуру при получении) + чистит локальные
// channel-таблицы этого владельца. Аватар канала (если был) — отдельно,
// deleteChannelLocally сам блобы не трогает (найдено разведкой кодовой
// базы этого прохода).
async function deleteOwnedChannels(ownerPubkey, privKey, dbKey, publish, serverUrl, opts) {
	const owned = await listOwnedChannels(ownerPubkey, dbKey);
	for (const channelRow of owned) {
		if (channelRow.avatar?.manifestDigest) {
			try {
				const manifest = await getManifest(channelRow.avatar.manifestDigest, { serverUrl, ...opts });
				for (const hash of contentBlobHashes(manifest)) await deleteBlob(serverUrl, hash, privKey, opts);
			} catch {
				// best-effort — сервер недоступен/блоб уже отсутствует, не блокирует остальное
			}
			try {
				await deleteBlob(serverUrl, channelRow.avatar.manifestDigest, privKey, opts);
			} catch {}
		}
		try {
			await deleteChannel(ownerPubkey, privKey, dbKey, channelRow.id, publish);
		} catch {
			// сеть недоступна/publish отклонён — локальную зачистку канала всё равно
			// довершит общий проход по files_nodes-таблицам ниже (channels — owner-scoped)
		}
	}
}

// Best-effort — собственные файлы из "Файлы": у каждого файла блоб манифеста
// и блобы содержимого (один у v1, по куску у v2). Ключ расшифровки НЕ нужен
// для удаления (BUD-02 delete-auth проверяет только подпись pubkey загрузчика).
async function deleteOwnFileBlobs(ownerPubkey, privKey, serverUrl, opts) {
	const treeState = await loadTreeState(ownerPubkey);
	for (const node of treeState.nodes.values()) {
		if (node.kind !== "file" || !node.blob) continue;
		try {
			const manifest = await getManifest(node.blob, { serverUrl, ...opts });
			for (const hash of contentBlobHashes(manifest)) await deleteBlob(serverUrl, hash, privKey, opts);
		} catch {}
		try {
			await deleteBlob(serverUrl, node.blob, privKey, opts);
		} catch {}
	}
}

// Best-effort — закрытые решения по контактам (kind 30078) и закрытый список
// блокировок (kind 10000) заменяются пустыми, документ решений ещё и
// удаляется kind 5. Содержимое и так зашифровано себе, но пустая замена не
// оставляет на реле даже объёма. created_at — строго новее своих копий.
async function clearContactDecisions(ownerPubkey, privKey, publish) {
	const own = await db.table("events").filter((e) => e.pubkey === ownerPubkey && (e.kind === CONTACT_DECISIONS_KIND || e.kind === 10000)).toArray();
	const newest = own.reduce((max, e) => Math.max(max, e.created_at || 0), 0);
	const createdAt = Math.max(Math.floor(Date.now() / 1000), newest + 1);
	for (const event of [
		buildDecisionsEvent(privKey, new Map(), createdAt),
		buildMuteListEvent(privKey, [], createdAt),
		buildAddressableDeletionEvent(privKey, CONTACT_DECISIONS_KIND, CONTACT_DECISIONS_D),
	]) {
		try {
			await publish(event);
		} catch {}
	}
}

// Полная локальная зачистка — БЕЗ сети, всегда доводится до конца.
// groupMembers/deletions/events не owner-scoped напрямую по одному полю —
// отдельная логика для каждой. keystore — последней (сама запись аккаунта,
// после неё listAccounts() аккаунт больше не покажет).
async function wipeLocalData(ownerPubkey) {
	const ownGroupIds = (await db.table("groups").where("owner").equals(ownerPubkey).toArray()).map((g) => g.id);

	for (const table of OWNER_PUBKEY_TABLES) {
		await db.table(table).where("ownerPubkey").equals(ownerPubkey).delete();
	}
	for (const table of OWNER_TABLES) {
		await db.table(table).where("owner").equals(ownerPubkey).delete();
	}
	for (const groupId of ownGroupIds) {
		await db.table("groupMembers").where("groupId").equals(groupId).delete();
	}
	await db.table("deletions").where("deleterPubkey").equals(ownerPubkey).delete();
	// events — только события, АВТОРОМ которых является сам аккаунт (не все
	// закэшированные события, среди которых полно чужих — pubkey тут автор
	// в сети, не "локальный владелец"). Нет отдельного индекса по одному
	// pubkey (только [pubkey+kind]) — полный скан таблицы, приемлемо для
	// объёма персонального мессенджера.
	await db.table("events").filter((e) => e.pubkey === ownerPubkey).delete();
	// Расшифрованный ключ сессии браузера лежит отдельно от keystore. Стереть
	// вместе с аккаунтом, иначе следующий заход поднял бы его без пароля.
	await db.table("unlockSession").delete(ownerPubkey);
	await db.table("keystore").delete(ownerPubkey);
}

// Точка входа — вызывается из UI (settings.jsx) ПОСЛЕ подтверждения
// (повторный ввод логина+пароля — проверяется вызывающей стороной).
export async function deleteAccountEverywhere(ownerPubkey, privKey, dbKey, login, publish, serverUrl, opts = {}) {
	// Э-PUSH П3.2 «при удалении аккаунта — DELETE и снятие топика». privKey
	// ещё валиден (параметр, не перечитывается из keystore) — не важно, что это
	// best-effort ДО wipeLocalData ниже: unregisterPushForAccount читает только
	// localStorage, keystore здесь не трогает.
	try {
		await unregisterPushForAccount(ownerPubkey, privKey);
	} catch {}
	try {
		await unregisterWebhookForAccount(ownerPubkey, privKey);
	} catch {}
	try {
		await tombstoneProfile(ownerPubkey, login, privKey, publish);
	} catch {}
	try {
		await deleteOwnedChannels(ownerPubkey, privKey, dbKey, publish, serverUrl, opts);
	} catch {}
	try {
		await deleteOwnFileBlobs(ownerPubkey, privKey, serverUrl, opts);
	} catch {}
	try {
		await clearContactDecisions(ownerPubkey, privKey, publish);
	} catch {}
	await wipeLocalData(ownerPubkey);
}
