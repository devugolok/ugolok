// Одна отправка уже залитого файла: запись в свой канал или сообщение контакту.
// Байты не копируются — в событие кладётся ссылка referenceStoredFile.
import { createDraftPost, publishPost, deletePost } from "../../../domain/content/post.js";
import { addTargetToGroupOf } from "../../../domain/uploads/journal.js";
import { sendChatMessageAction } from "../../signals/chats.js";
import { currentUser, privKeySig, dbKeySig } from "../../signals/auth.js";
import { publish, publishToContact, fetchDeviceKeyPackages, refreshGroupMessageSubscription, ensureConnected, nextLamportTick } from "../../signals/transport.js";

export async function sendStoredFile({ kind, id, caption, attachment, manifestDigest }) {
	const ownerPubkey = currentUser.value.id;
	const privKey = privKeySig.value;
	const dbKey = dbKeySig.value;
	if (manifestDigest) await addTargetToGroupOf(manifestDigest, id);
	if (kind === "channel") {
		let postId = null;
		try {
			const created = await createDraftPost(ownerPubkey, dbKey, id, {
				text: caption,
				attachments: [attachment],
				title: null,
			});
			postId = created.postId;
			await publishPost(ownerPubkey, privKey, dbKey, postId, publish);
		} catch (err) {
			// Черновик пишется только на время публикации. Если запись не ушла,
			// локальную строку убираем: закрытое окно ничего не оставляет.
			if (postId) {
				try {
					await deletePost(ownerPubkey, privKey, postId, publish);
				} catch {
					// Ошибка отправки важнее: строка диалога всё равно покажет её.
				}
			}
			throw err;
		}
		return;
	}
	if (kind === "contact") {
		await ensureConnected(ownerPubkey, privKey, dbKey);
		const lamportTs = await nextLamportTick(ownerPubkey);
		await sendChatMessageAction(
			ownerPubkey,
			privKey,
			dbKey,
			id,
			caption,
			lamportTs,
			(event) => publishToContact(event, id),
			fetchDeviceKeyPackages,
			refreshGroupMessageSubscription,
			[attachment],
		);
		return;
	}
	throw new Error(`unknown recipient kind ${kind}`);
}
