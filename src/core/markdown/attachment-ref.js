// Картинка внутри текста поста — ссылка на СВОЁ вложение поста: ![подпись](att:<manifestDigest>).
// Никаких внешних адресов: показ берёт файл только из вложений этого же поста (шифрованный blob),
// внешние ![..](https://…) по-прежнему показываются ссылкой. Пока файл не загружен (форма поста),
// в тексте стоит временная ссылка att:pending-<uuid>; при отправке она заменяется на digest,
// а не загруженная (файл убрали из лотка) — на просто подпись.
import { parseRich } from "./parse.js";

const DIGEST_REF = /^att:([0-9a-f]{64})$/;
const PENDING_REF = /!\[((?:\\.|[^\]\\])*)\]\(att:pending-([0-9a-f-]{36})\)/g;

export function attachmentRef(digest) {
	return "att:" + digest;
}

export function pendingAttachmentRef(id) {
	return "att:pending-" + id;
}

// -> digest или null (всё, что не att:<64 hex>, — не ссылка на вложение)
export function parseAttachmentRef(url) {
	const m = DIGEST_REF.exec(url ?? "");
	return m ? m[1] : null;
}

// Множество digest'ов вложений, которые текст показывает у себя внутри.
export function referencedAttachmentDigests(source) {
	const found = new Set();
	if (!source || !source.includes("att:")) return found;
	const walk = (node) => {
		if (node.type === "image") {
			const digest = parseAttachmentRef(node.url);
			if (digest) found.add(digest);
		}
		node.children?.forEach(walk);
	};
	walk(parseRich(source));
	return found;
}

// pendingId -> digest. Не найденные временные ссылки превращаются в подпись.
export function resolvePendingAttachmentRefs(source, idToDigest) {
	return source.replace(PENDING_REF, (_, alt, id) => (idToDigest.has(id) ? `![${alt}](${attachmentRef(idToDigest.get(id))})` : alt));
}

// Вложения поста, разделённые на показанные в тексте и остальные (для галереи под текстом).
export function splitInlineAttachments(source, attachments) {
	const list = attachments ?? [];
	const inText = referencedAttachmentDigests(source);
	if (inText.size === 0) return { inline: [], rest: list };
	return { inline: list.filter((a) => inText.has(a.manifestDigest)), rest: list.filter((a) => !inText.has(a.manifestDigest)) };
}
