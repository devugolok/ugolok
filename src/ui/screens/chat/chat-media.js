// Вложения переписки для среза по типу и плейлист просмотрщика. Чистые функции,
// вынесены из chat-window.jsx (2026-10-22).
import { collectChatScope, findRefPosition } from "../../../domain/media/scope.js";
import { classOf, refFromAttachment } from "../../../domain/media/media-ref.js";

// Пары {message, attachment} всей переписки для <AttachmentSlices>. Голосовые
// исключены — их нет и в плейлисте collectChatScope (показать и не суметь открыть хуже).
export function chatAttachmentItems(messages) {
	const result = [];
	for (const message of messages) {
		for (const attachment of message.attachments || []) {
			if (attachment.voice) continue;
			result.push({ message, attachment });
		}
	}
	return result;
}

// Что открыть в просмотрщике по клику на вложение: { refs, position } или null.
// typeFilter задан — плейлист строго из видимого среза этого класса, иначе вся переписка.
// sourceMeta {msgId: message.id} — тот же ключ, что строит collectChatScope.
export function mediaTarget(messages, message, attachment, typeFilter) {
	let refs = collectChatScope(messages);
	if (typeFilter) refs = refs.filter((r) => classOf(r.mime) === typeFilter);
	const target = refFromAttachment(attachment, { msgId: message.id });
	const position = findRefPosition(refs, target.digest, target.sourceMeta);
	return position === -1 ? null : { refs, position };
}
