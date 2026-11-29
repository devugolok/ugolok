// Фикстура NAY-82: 3000+ синтетических сообщений в отдельной IndexedDB.
// Байты вложений не качаются и не декодируются — только поля, которые
// переписка и так хранит. Полный проход — прежняя реализация loadChatWindow
// (снимок до этой задачи), чтобы сравнение времени было на тех же строках.
import "fake-indexeddb/auto";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { loadChatWindow } from "../src/core/sync/lazy-chat.js";
import { toEncryptedRow, fromEncryptedRow } from "../src/core/store/encrypted-table.js";
import { MESSAGES_PLAINTEXT_FIELDS } from "../src/core/store/table-fields.js";
import { normalizeMessageAttachments } from "../src/domain/messaging/chat.js";
import { parseDeletionText } from "../src/domain/messaging/deletions.js";
import { parseEditText } from "../src/domain/messaging/edits.js";
import { parseCursorText } from "../src/domain/messaging/peer-cursors.js";
import { parseReactionText } from "../src/domain/messaging/reactions.js";
import { buildDeletionText } from "../src/domain/messaging/deletions.js";
import { buildCursorText } from "../src/domain/messaging/peer-cursors.js";

const BOB_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(2)));
const ALICE_PUB = bytesToHex(getPublicKey(new Uint8Array(32).fill(1)));
const DB_KEY = crypto.getRandomValues(new Uint8Array(32));
const VISIBLE = 3000;
const CTL = 200;

before(async () => {
	await db.open();
});

after(() => {
	db.close();
});

function attachment(i) {
	const kind = i % 7;
	if (kind === 2) {
		return {
			text: "фото",
			attachments: [{ type: "image", mime: "image/jpeg", size: 80_000 + (i % 5) * 400_000, name: `p${i}.jpg`, sha256: "ab".repeat(32), blossomUrl: "https://blob.test/p", encryptionKey: "k" }],
		};
	}
	if (kind === 3) {
		return {
			text: "",
			attachments: [{ type: "video", mime: i % 2 ? "video/mp4" : "video/webm", size: 4_000_000, name: `v${i}.mp4`, sha256: "cd".repeat(32), blossomUrl: "https://blob.test/v", encryptionKey: "k" }],
		};
	}
	if (kind === 4) {
		return {
			text: "",
			attachments: [{ type: "audio", voice: true, mime: "audio/webm", size: 36_000, name: "voice.webm", sha256: "ef".repeat(32), blossomUrl: "https://blob.test/o", encryptionKey: "k" }],
		};
	}
	if (kind === 5) {
		return {
			text: "файл",
			attachments: [{ type: "file", mime: "application/pdf", size: 120_000, name: `f${i}.pdf`, sha256: "11".repeat(32), blossomUrl: "https://blob.test/f", encryptionKey: "k" }],
		};
	}
	if (kind === 6) {
		return {
			text: "старое фото",
			attachment: { type: "image", mime: "image/png", size: 555, name: "legacy.png", sha256: "c".repeat(64), blossomUrl: "https://blob.test/l", encryptionKey: i % 11 === 0 ? undefined : "key==" },
		};
	}
	if (kind === 1) return { text: "длинное сообщение ".repeat(40) };
	return { text: "ок" };
}

function enc(fields) {
	return toEncryptedRow(
		{ ownerPubkey: ALICE_PUB, chatId: BOB_PUB, senderPubkey: fields.lamportTs % 2 === 0 ? ALICE_PUB : BOB_PUB, status: "sent", ...fields },
		MESSAGES_PLAINTEXT_FIELDS,
		DB_KEY,
	);
}

async function loadChatWindowFullScan(ownerPubkey, contactPubkey, dbKey, { limit = 100, beforeSeq } = {}) {
	const raw = await db.table("messages").where("[ownerPubkey+chatId]").equals([ownerPubkey, contactPubkey]).toArray();
	let rows = raw.map((r) => normalizeMessageAttachments(fromEncryptedRow(r, dbKey)));
	rows = rows.filter((m) => parseDeletionText(m.text) === null && parseEditText(m.text) === null && parseCursorText(m.text) === null && parseReactionText(m.text) === null);
	rows.sort((a, b) => {
		if (a.lamportTs !== b.lamportTs) return a.lamportTs - b.lamportTs;
		if (a.senderPubkey !== b.senderPubkey) return a.senderPubkey < b.senderPubkey ? -1 : 1;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	});
	let source = rows;
	if (beforeSeq !== undefined) {
		const index = source.findIndex((m) => m.seq === beforeSeq);
		if (index !== -1) source = source.slice(0, index);
	}
	return { messages: source.slice(-limit), hasMore: source.length > limit };
}

async function timeCall(fn) {
	const start = performance.now();
	const value = await fn();
	return { ms: performance.now() - start, value };
}

test("окно 3000 сообщений совпадает с полным проходом и не читает всю таблицу", async () => {
	const rows = [];
	for (let i = 1; i <= VISIBLE; i++) {
		rows.push(enc({ lamportTs: i, id: `e${i}`, msgId: `m${i}`, ...attachment(i) }));
	}
	for (let i = 0; i < CTL; i++) {
		rows.push(enc({ lamportTs: 100_000 + i, id: `ctl${i}`, msgId: `ctl${i}`, text: buildDeletionText(`m${i}`), ctl: true }));
	}
	for (let i = 0; i < 10; i++) {
		rows.push(enc({ lamportTs: 90_000 + i, id: `oldctl${i}`, msgId: `oldctl${i}`, text: buildCursorText({ d: 1, r: 1 }) }));
	}
	await db.table("messages").clear();
	for (let i = 0; i < rows.length; i += 500) await db.table("messages").bulkAdd(rows.slice(i, i + 500));
	await db.table("messages").add(enc({ lamportTs: 7, id: "late", msgId: "late", text: "опоздало" }));

	const coldWindow = await timeCall(() => loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 }));
	const warmFull = await timeCall(() => loadChatWindowFullScan(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 }));
	const warmWindow = await timeCall(() => loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 }));
	const warmFullAgain = await timeCall(() => loadChatWindowFullScan(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100 }));

	const ids = (page) => page.messages.map((m) => m.msgId);
	assert.deepEqual(ids(coldWindow.value), ids(warmFull.value));
	assert.deepEqual(ids(warmWindow.value), ids(warmFullAgain.value));
	assert.equal(coldWindow.value.messages.length, 100);
	assert.equal(coldWindow.value.messages[0].lamportTs, VISIBLE - 99);
	assert.equal(coldWindow.value.messages[99].lamportTs, VISIBLE);
	assert.equal(coldWindow.value.hasMore, true);
	assert.ok(coldWindow.value.messages.every((m) => m.msgId !== "late" && !String(m.msgId).startsWith("ctl") && !String(m.msgId).startsWith("oldctl")));
	assert.ok(coldWindow.value.messages.some((m) => Array.isArray(m.attachments) && m.attachments.length === 1));

	const older = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100, beforeSeq: coldWindow.value.messages[0].seq });
	const olderFull = await loadChatWindowFullScan(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100, beforeSeq: coldWindow.value.messages[0].seq });
	assert.deepEqual(ids(older), ids(olderFull));
	assert.equal(older.messages[0].lamportTs, VISIBLE - 199);
	assert.equal(older.messages[99].lamportTs, VISIBLE - 100);

	const seen = [];
	let page = coldWindow.value;
	let guard = 0;
	while (guard < 40) {
		seen.push(...page.messages);
		if (!page.hasMore) break;
		page = await loadChatWindow(ALICE_PUB, BOB_PUB, DB_KEY, { limit: 100, beforeSeq: page.messages[0].seq });
		guard += 1;
	}
	assert.equal(page.hasMore, false);
	const full = await loadChatWindowFullScan(ALICE_PUB, BOB_PUB, DB_KEY, { limit: VISIBLE + 5 });
	const seenIds = seen.map((m) => m.msgId);
	assert.equal(new Set(seenIds).size, seenIds.length, "страницы не повторяют сообщения");
	assert.deepEqual(new Set(seenIds), new Set(full.messages.map((m) => m.msgId)));
	assert.ok(seenIds.includes("late"));

	console.log(JSON.stringify({
		rows: rows.length + 1,
		visible: VISIBLE + 1,
		ctl: CTL,
		pages: guard + 1,
		coldWindowMs: Math.round(coldWindow.ms * 10) / 10,
		warmFullMs: Math.round(warmFull.ms * 10) / 10,
		warmWindowMs: Math.round(warmWindow.ms * 10) / 10,
		warmFullAgainMs: Math.round(warmFullAgain.ms * 10) / 10,
	}));
});
