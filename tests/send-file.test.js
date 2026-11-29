// «Отправить» файл: пункт меню, выбор с памятью подписи, порядок отправки и пределы подписи.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MAX_MESSAGE_LENGTH } from "../src/ui/screens/chat/message-limits.js";
import { MAX_PLAINTEXT_BYTES } from "../src/core/crypto/nip44.js";
import { POST_MAX_PLAIN_LENGTH } from "../src/domain/content/post-size.js";
import {
	CONTACT_CAPTION_MAX,
	SEND_FILL_WARN,
	captionBlocksSend,
	channelCaptionProblems,
	channelKey,
	contactCaptionProblems,
	contactKey,
	emptySendSession,
	hasSendError,
	markStatus,
	matchesQuery,
	orderedPendingIds,
	parseRecipientKey,
	sendMenuOffer,
	setCaption,
	toggleRecipient,
	chatPlaintextLimitBytes,
} from "../src/domain/files/send-file.js";

const attachment = {
	type: "file",
	manifestDigest: "ab".repeat(32),
	fileKey: "AAAA",
	mime: "application/pdf",
	size: 120,
	name: "a.pdf",
};

test("пункт «Отправить» только у своего файла; стёртый с сервера — виден, но выключен", () => {
	assert.deepEqual(sendMenuOffer({ kind: "file" }), { show: true, disabled: false });
	assert.deepEqual(sendMenuOffer({ kind: "file", freed: true }), { show: true, disabled: true });
	assert.deepEqual(sendMenuOffer({ kind: "dir" }), { show: false, disabled: false });
	assert.deepEqual(sendMenuOffer({ kind: "file", inTrash: true }), { show: false, disabled: false });
	assert.deepEqual(sendMenuOffer({ kind: "file", received: true }), { show: false, disabled: false });
});

test("снятая галочка не стирает подпись; успешная строка не уходит повторно", () => {
	let session = emptySendSession();
	const channel = channelKey("ch-1");
	const contact = contactKey("aa".repeat(32));
	session = toggleRecipient(session, channel);
	session = setCaption(session, channel, "черновик");
	session = toggleRecipient(session, channel);
	assert.equal(session.selected.has(channel), false);
	assert.equal(session.captions.get(channel), "черновик");
	session = toggleRecipient(session, channel);
	session = toggleRecipient(session, contact);
	session = markStatus(session, channel, "sent");
	assert.deepEqual(orderedPendingIds(["ch-1", "ch-2"], ["aa".repeat(32)], session), [contact]);
	assert.equal(hasSendError(session), false);
	session = markStatus(session, contact, "error", "сеть");
	assert.equal(hasSendError(session), true);
	assert.deepEqual(parseRecipientKey(channel), { kind: "channel", id: "ch-1" });
});

test("поиск по имени не зависит от регистра", () => {
	assert.equal(matchesQuery("Фото", "фот"), true);
	assert.equal(matchesQuery("Фото", "видео"), false);
	assert.equal(matchesQuery("Фото", "  "), true);
});

test("предел подписи контакту совпадает с полем чата и с порогом до сдвига ратчета", () => {
	assert.equal(CONTACT_CAPTION_MAX, MAX_MESSAGE_LENGTH);
	assert.equal(MAX_PLAINTEXT_BYTES, 65535);
	assert.equal(chatPlaintextLimitBytes(), Math.floor((65535 * 3) / 4) - 4096);
	const chatSrc = readFileSync(new URL("../src/domain/messaging/chat.js", import.meta.url), "utf8");
	assert.match(chatSrc, /SAFE_PLAINTEXT_MARGIN_BYTES = 4096/);
	assert.match(chatSrc, /Math\.floor\(\(MAX_PLAINTEXT_BYTES \* 3\) \/ 4\) - SAFE_PLAINTEXT_MARGIN_BYTES/);
});

test("каналу считаются знаки без разметки, контакту — сырое поле; предупреждение с 80%", () => {
	const starred = `**${"я".repeat(POST_MAX_PLAIN_LENGTH)}**`;
	const channel = channelCaptionProblems(starred, attachment);
	const contact = contactCaptionProblems(starred, attachment);
	assert.equal(channel.tooLong, false);
	assert.equal(contact.tooLong, true);
	assert.equal(captionBlocksSend("contact", starred, attachment), true);
	assert.equal(captionBlocksSend("channel", "коротко", attachment), false);
	const near = contactCaptionProblems("я".repeat(Math.ceil(CONTACT_CAPTION_MAX * SEND_FILL_WARN)), attachment);
	assert.ok(near.fill >= SEND_FILL_WARN);
	assert.equal(near.tooLong, false);
	assert.equal(contactCaptionProblems("я".repeat(CONTACT_CAPTION_MAX + 1), attachment).tooLong, true);
});
