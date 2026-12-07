import { acceptInboxRequest, declineInboxInvite, inboxDedupKey, pruneInboxForExistingConversations } from "../../domain/messaging/inbox-requests.js";
import { publishChatTombstones } from "../../domain/messaging/chat-tombstone-sync.js";
import { markJournalDedupRead } from "../../domain/notifications/journal.js";
import { markJournalReadDedup } from "../../domain/notifications/journal-read.js";
import { openChat } from "./place.js";
import { dbKeySig, privKeySig } from "./auth.js";
import { netPublish as publish } from "./net-publish.js";

export async function refreshInboxRequests(ownerPubkey, dbKey) {
	return pruneInboxForExistingConversations(ownerPubkey, dbKey, { privKey: privKeySig.value, publish });
}

async function rememberInboxDismissed(ownerPubkey, dbKey, senderPubkey) {
	const dedupKey = inboxDedupKey(senderPubkey);
	await markJournalDedupRead(ownerPubkey, dedupKey).catch(() => {});
	const key = dbKey ?? dbKeySig.value;
	const privKey = privKeySig.value;
	if (!key || !privKey) return;
	await markJournalReadDedup(ownerPubkey, privKey, key, dedupKey, publish).catch(() => {});
}

// Находка 3 (CONTRACTS.md, этап 27): acceptInboxRequest сама не подписывает устройство
// на #h новой MLS-группы — вызывающий код обязан вызвать refreshGroupMessageSubscription
// сразу следом (тот же принцип, что ensureChatEstablished, этап 24).
export async function acceptInboxRequestAction(ownerPubkey, privKey, dbKey, senderPubkey, refreshGroupMessageSubscription, publish, { navigate = true } = {}) {
	await acceptInboxRequest(ownerPubkey, dbKey, senderPubkey);
	await rememberInboxDismissed(ownerPubkey, dbKey, senderPubkey);
	await refreshGroupMessageSubscription(ownerPubkey, privKey, dbKey, publish);
	// Из уже открытого чата навигация не нужна: openChat без backTo стёр бы
	// «Назад» в контакты.
	if (navigate) openChat(senderPubkey);
}

// extra — ключи экрана. Сигналы сеанса запасные: без них надгробие остаётся
// только в этой базе и после переустановки заявка вернулась бы с релея.
export async function rejectInboxRequestAction(ownerPubkey, senderPubkey, extra = {}) {
	const dbKey = extra.dbKey ?? dbKeySig.value ?? null;
	const privKey = extra.privKey ?? privKeySig.value ?? null;
	const publishFn = extra.publish ?? publish;
	await declineInboxInvite(ownerPubkey, dbKey, senderPubkey);
	if (privKey && dbKey) await publishChatTombstones(ownerPubkey, privKey, dbKey, publishFn).catch(() => {});
	await rememberInboxDismissed(ownerPubkey, dbKey, senderPubkey);
}
