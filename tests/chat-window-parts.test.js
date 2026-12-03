// Чистые части окна чата: вложения для среза по типу, плейлист просмотрщика, плашки над лентой.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatAttachmentItems, mediaTarget } from "../src/ui/screens/chat/chat-media.js";
import { chatBanners } from "../src/ui/screens/chat/chat-banners.js";

const att = (digest, mime, extra = {}) => ({ manifestDigest: digest, fileKey: "AAAA", mime, name: digest, size: 1, ...extra });
const photo = att("p1", "image/png");
const clip = att("v1", "video/mp4");
const voice = att("a1", "audio/ogg", { voice: true });
const photo2 = att("p2", "image/jpeg");
const messages = [
	{ id: "e1", attachments: [photo, voice] },
	{ id: "e2", attachments: [clip] },
	{ id: "e3" },
	{ id: "e4", attachments: [photo2] },
];

test("вложения для срезов — все, кроме голосовых, в порядке ленты", () => {
	assert.deepEqual(
		chatAttachmentItems(messages).map((i) => [i.message.id, i.attachment.manifestDigest]),
		[["e1", "p1"], ["e2", "v1"], ["e4", "p2"]],
	);
});

test("клик по вложению: плейлист всей переписки и позиция в нём", () => {
	const target = mediaTarget(messages, messages[3], photo2);
	assert.deepEqual(target.refs.map((r) => r.digest), ["p1", "v1", "p2"]);
	assert.equal(target.position, 2);
});

test("клик в срезе по типу: плейлист только этого класса", () => {
	const target = mediaTarget(messages, messages[3], photo2, "image");
	assert.deepEqual(target.refs.map((r) => r.digest), ["p1", "p2"]);
	assert.equal(target.position, 1);
});

test("голосовое или вложение не из этой переписки — открывать нечего", () => {
	assert.equal(mediaTarget(messages, messages[0], voice), null);
	assert.equal(mediaTarget(messages, messages[0], att("zz", "image/png")), null);
});

const me = "me";
const peer = "peer";

test("плашка «жду установления переписки» — только для своих сообщений из очереди; время — самое старое", () => {
	const msgs = [
		{ msgId: "m1", senderPubkey: me, status: "queued", sentAt: 300 },
		{ msgId: "m2", senderPubkey: me, status: "queued", sentAt: 100 },
		{ msgId: "m3", senderPubkey: me, status: "queued", sentAt: 50 },
	];
	const b = chatBanners({ messages: msgs, ownerPubkey: me, pendingMsgIds: new Set(["m1", "m2"]), contacts: [peer], contactPubkey: peer });
	assert.equal(b.awaitingCommitter, true);
	assert.equal(b.oldestQueuedAt, 100);
	const none = chatBanners({ messages: msgs, ownerPubkey: me, pendingMsgIds: new Set(), contacts: [peer], contactPubkey: peer });
	assert.equal(none.awaitingCommitter, false);
	assert.equal(none.oldestQueuedAt, null);
});

test("«заявка не принята» — только если собеседника нет в контактах и он здесь не писал", () => {
	const mine = [{ msgId: "m1", senderPubkey: me, status: "sent", sentAt: 1 }];
	const base = { ownerPubkey: me, pendingMsgIds: new Set(), contactPubkey: peer };
	assert.equal(chatBanners({ ...base, messages: mine, contacts: [] }).pendingStrangerAcceptance, true);
	assert.equal(chatBanners({ ...base, messages: mine, contacts: [peer] }).pendingStrangerAcceptance, false);
	assert.equal(chatBanners({ ...base, messages: [...mine, { msgId: "x", senderPubkey: peer }], contacts: [] }).pendingStrangerAcceptance, false);
});

test("мультиустройство: очередь при уже бывшей переписке — плашка «браузер не подключён», не «ждём собеседника»", async () => {
	const { shouldOfferChatRecover, CHAT_RECOVER_OFFER_AFTER_MS } = await import("../src/domain/messaging/chat-recover.js");
	const history = [
		{ msgId: "old", senderPubkey: peer, status: "received", sentAt: 10 },
		{ msgId: "q", senderPubkey: me, status: "queued", sentAt: 100 },
	];
	const b = chatBanners({ messages: history, ownerPubkey: me, pendingMsgIds: new Set(["q"]), contacts: [peer], contactPubkey: peer });
	assert.equal(b.awaitingCommitter, true);
	assert.equal(b.awaitingOwnDevice, true);
	const fresh = chatBanners({ messages: [history[1]], ownerPubkey: me, pendingMsgIds: new Set(["q"]), contacts: [peer], contactPubkey: peer });
	assert.equal(fresh.awaitingOwnDevice, false, "первая переписка — обычное ожидание собеседника");
	assert.equal(shouldOfferChatRecover(100, 100_000 + CHAT_RECOVER_OFFER_AFTER_MS - 1), false);
	assert.equal(shouldOfferChatRecover(100, 100_000 + CHAT_RECOVER_OFFER_AFTER_MS), true);
});
