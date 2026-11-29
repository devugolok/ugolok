// «Отправить» файл из «Файлов»: кому показывать пункт, как держать выбор и
// подписи, и когда подпись уже не влезет в сообщение контакту или запись канала.
// Сеть и публикация — в screens/files/send-file-action.js. Здесь только решения.
import { MAX_PLAINTEXT_BYTES } from "../../core/crypto/nip44.js";
import { parseRich } from "../../core/markdown/parse.js";
import { toPlainText } from "../../core/markdown/to-plain.js";
import { estimatePostEventBytes, POST_MAX_EVENT_BYTES, POST_MAX_PLAIN_LENGTH } from "../content/post-size.js";

// Потолок знаков — как у поля чата (ui/screens/chat/message-limits.js).
export const CONTACT_CAPTION_MAX = 10000;
// С какого заполнения показывать счётчик. Тот же порог, что у формы записи (POST_FILL_WARN).
export const SEND_FILL_WARN = 0.8;
// Запас до MLS-шифрования. Тот же порог, что prepareOutgoingMessage в
// domain/messaging/chat.js: floor(MAX_PLAINTEXT_BYTES * 3/4) − 4096.
// Событие, которое не влезет, чат отвергнет ещё до сдвига ратчета.
const CHAT_PLAINTEXT_MARGIN_BYTES = 4096;

export function chatPlaintextLimitBytes() {
	return Math.floor((MAX_PLAINTEXT_BYTES * 3) / 4) - CHAT_PLAINTEXT_MARGIN_BYTES;
}

// Пункт меню только у своего файла. Корзина, папка и чужая доля — без пункта.
// Файл, стёртый с сервера, пункт показывает, но не даёт нажать: скачивать нечего.
export function sendMenuOffer({ kind, inTrash = false, received = false, freed = false } = {}) {
	if (inTrash || received || kind !== "file") return { show: false, disabled: false };
	if (freed) return { show: true, disabled: true };
	return { show: true, disabled: false };
}

export function channelKey(id) {
	return `channel:${id}`;
}

export function contactKey(id) {
	return `contact:${id}`;
}

export function parseRecipientKey(key) {
	const splitAt = String(key).indexOf(":");
	if (splitAt <= 0) throw new Error("bad recipient key");
	return { kind: key.slice(0, splitAt), id: key.slice(splitAt + 1) };
}

export function emptySendSession() {
	return { selected: new Set(), captions: new Map(), statuses: new Map() };
}

// Снятие галочки не стирает подпись: пока окно открыто, текст на месте.
export function toggleRecipient(session, key) {
	const selected = new Set(session.selected);
	if (selected.has(key)) selected.delete(key);
	else selected.add(key);
	return { selected, captions: session.captions, statuses: session.statuses };
}

export function setCaption(session, key, text) {
	const captions = new Map(session.captions);
	captions.set(key, text);
	return { selected: session.selected, captions, statuses: session.statuses };
}

export function markStatus(session, key, state, message = "") {
	const statuses = new Map(session.statuses);
	statuses.set(key, { state, message });
	return { selected: session.selected, captions: session.captions, statuses };
}

// Уже отправленные строки повторно не берём. Порядок — как в списках окна:
// сначала свои каналы, потом контакты.
export function orderedPendingIds(channelIds, contactIds, session) {
	const ids = [];
	for (const id of channelIds) {
		const key = channelKey(id);
		if (session.selected.has(key) && session.statuses.get(key)?.state !== "sent") ids.push(key);
	}
	for (const id of contactIds) {
		const key = contactKey(id);
		if (session.selected.has(key) && session.statuses.get(key)?.state !== "sent") ids.push(key);
	}
	return ids;
}

export function hasSendError(session) {
	for (const key of session.selected) {
		if (session.statuses.get(key)?.state === "error") return true;
	}
	return false;
}

export function matchesQuery(name, query) {
	const needle = String(query ?? "").trim().toLocaleLowerCase();
	if (!needle) return true;
	return String(name ?? "").toLocaleLowerCase().includes(needle);
}

function estimateChatPlaintextBytes(text, attachment) {
	const payload = {
		text,
		lamportTs: 2_000_000_000,
		msgId: "0123456789abcdef0123456789abcdef",
		sentAt: 2_000_000_000,
		senderPubkey: "a".repeat(64),
	};
	if (attachment) payload.attachments = [attachment];
	return new TextEncoder().encode(JSON.stringify(payload)).length;
}

// Контакту: сырая длина поля, как в чате, и размер события. Каналу: видимый
// текст без разметки и оценка события записи, как в форме поста.
export function contactCaptionProblems(text, attachment) {
	const chars = text.length;
	const bytes = estimateChatPlaintextBytes(text, attachment);
	const maxBytes = chatPlaintextLimitBytes();
	return {
		tooLong: chars > CONTACT_CAPTION_MAX,
		tooLarge: bytes > maxBytes,
		fill: Math.max(chars / CONTACT_CAPTION_MAX, bytes / maxBytes),
		maxChars: CONTACT_CAPTION_MAX,
	};
}

export function channelCaptionProblems(text, attachment) {
	const plain = text ? toPlainText(parseRich(text)) : "";
	const bytes = estimatePostEventBytes({
		text,
		title: null,
		attachments: attachment ? [attachment] : [],
		extraAttachments: 0,
	});
	return {
		tooLong: plain.length > POST_MAX_PLAIN_LENGTH,
		tooLarge: bytes > POST_MAX_EVENT_BYTES,
		fill: Math.max(plain.length / POST_MAX_PLAIN_LENGTH, bytes / POST_MAX_EVENT_BYTES),
		maxChars: POST_MAX_PLAIN_LENGTH,
	};
}

export function captionBlocksSend(kind, caption, attachment) {
	const problems = kind === "channel" ? channelCaptionProblems(caption, attachment) : contactCaptionProblems(caption, attachment);
	return problems.tooLong || problems.tooLarge;
}
