// Один клиент NAY-88: свой процесс, своя IndexedDB. Родитель шлёт команды по IPC.
// Это не вкладка браузера и не телефон.
import "fake-indexeddb/auto";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { db } from "../../src/core/store/database.js";
import { getPublicKey } from "../../src/core/crypto/keys.js";
import { sign, verify } from "../../src/core/crypto/sign.js";
import { createResilientVerify } from "../../src/core/transport/resilient-verify.js";
import { createRelayConnection } from "../../src/core/transport/relay-pool.js";
import { createPublisher } from "../../src/core/transport/publisher.js";
import { oneShotRequest } from "../../src/core/transport/deadline.js";
import { backfillHistory, historyStreamKey } from "../../src/core/sync/history-backfill.js";
import { startIncrementalSync } from "../../src/core/sync/incremental-sync.js";
import { getSyncState, setSyncState } from "../../src/core/sync/bootstrap.js";
import { mergeEvents } from "../../src/core/sync/g-set.js";
import { shouldSkipColdBootstrap } from "../../src/ui/signals/warm-unlock.js";
import { bindTransportContext } from "../../src/ui/signals/transport/ctx.js";
import { processedEventIds } from "../../src/ui/signals/transport/event-gate.js";
import { syncMirroredHistory } from "../../src/ui/signals/transport/routes/mirror.js";
import { deriveMasterSecret, deriveMirrorKey } from "../../src/core/crypto/derivation.js";
import { buildMirrorEvent } from "../../src/domain/messaging/mirror.js";
import { createChannel, receiveChannelKeyGrant, receiveChannelMetadata } from "../../src/domain/content/channel.js";
import { encryptChannelContent } from "../../src/core/crypto/channel-key.js";
import { fromEncryptedRow } from "../../src/core/store/encrypted-table.js";
import {
	createDraftPost,
	publishPost,
	deletePost,
	receivePost,
	receivePostDeletion,
	getPost,
	setPostDue,
	setPostDone,
	listDueRecords,
} from "../../src/domain/content/post.js";
import { addComment, receiveComment } from "../../src/domain/content/comments.js";
import { sendChannelMessage, receiveChannelMessage } from "../../src/domain/content/channel-chat.js";
import { savePostDraft, getPostDraft, foldPostDraft, newPostDraftKey } from "../../src/domain/content/post-drafts.js";
import { foldPostMarker } from "../../src/domain/content/post-marker.js";
import { dbKeySig, privKeySig } from "../../src/ui/signals/auth.js";
import { initFiles, createFolder, rebuildFilesLog, projected } from "../../src/ui/signals/files.js";
import { ROOT_ID } from "../../src/domain/files/tree.js";

const verifyBatch = createResilientVerify(null, verify);

let priv;
let pub;
let dbKey;
let connection;
let publisher;
let syncCtl;
let caughtUpCount = 0;
let channelId = null;
let channelTopic = null;
// Внешние «connected»/«subscribed» — сокет можно слать. Флаг ставит onStateChange,
// когда имя ушло с открытого: так ожидание реконнекта не возвращается на старом состоянии.
let leftOpen = false;

function isOpenState() {
	const state = connection?.getState();
	return state === "connected" || state === "subscribed";
}

function publish(event) {
	return publisher.publish(event);
}

function syncArgs() {
	return { privKey: priv, dbKey, publish };
}

async function waitUntil(pred, ms, label) {
	const start = Date.now();
	while (Date.now() - start < ms) {
		if (pred()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(label);
}

async function connect(url) {
	connection = createRelayConnection(url, {
		autoReconnect: true,
		heartbeatIntervalMs: 0,
		backoff: { baseMs: 40, maxMs: 200, multiplier: 1.5, jitter: 0 },
		onStateChange(next) {
			if (next !== "connected" && next !== "subscribed") leftOpen = true;
		},
	});
	publisher = createPublisher(connection, { batchSize: 1, timeoutMs: 2500 });
	connection.addMessageHandler(publisher.handleMessage);
	bindTransportContext({
		connection: () => connection,
		verifyBatch: () => verifyBatch,
		subs: {},
		session: () => ({}),
		publish,
	});
	connection.connect();
	await waitUntil(() => connection.getState() === "connected" || connection.getState() === "subscribed", 5000, "нет соединения");
}

async function fetchEvents(filter) {
	return oneShotRequest(connection, [filter], { timeoutMs: 8000, verifyBatch });
}

async function clockValue() {
	const row = await db.table("clock").get([pub, "lamport"]);
	return typeof row?.value === "number" ? row.value : 0;
}

async function commentRow(commentId) {
	const raw = await db.table("comments").get([pub, commentId]);
	if (!raw) return null;
	const row = fromEncryptedRow(raw, dbKey);
	return { text: row.text, createdAt: row.createdAt, lastEventCreatedAt: raw.lastEventCreatedAt ?? null };
}

async function chatRow(messageId) {
	const raw = await db.table("channelMessages").get([pub, messageId]);
	if (!raw) return null;
	const row = fromEncryptedRow(raw, dbKey);
	return { text: row.text, createdAt: row.createdAt, lastEventCreatedAt: raw.lastEventCreatedAt ?? null };
}

const commands = {
	async start(msg) {
		priv = hexToBytes(msg.privKeyHex);
		pub = bytesToHex(getPublicKey(priv));
		dbKey = hexToBytes(msg.dbKeyHex);
		dbKeySig.value = dbKey;
		privKeySig.value = priv;
		await db.open();
		await connect(msg.url);
		return { pub };
	},
	async armDisconnectWatch() {
		leftOpen = false;
		return connection.getState();
	},
	async waitReconnected() {
		await waitUntil(() => leftOpen, 5000, "обрыв не увидели, состояние " + connection.getState());
		await waitUntil(() => isOpenState(), 5000, "реконнект не дошёл: " + connection.getState());
		return connection.getState();
	},
	async backfill(msg) {
		const ids = [];
		const result = await backfillHistory({
			connection,
			ownerPubkey: pub,
			stream: msg.stream,
			filter: msg.filter,
			verifyBatch,
			throwOnFirstError: true,
			timeoutMs: 8000,
			onPage(events) {
				for (const event of events) ids.push(event.id);
			},
		});
		return { exhausted: result.exhausted, pages: result.pages, count: result.count, ids };
	},
	async setSyncState(msg) {
		await setSyncState(connection.getUrl(), msg.lastSeen);
		return getSyncState(connection.getUrl());
	},
	async syncState() {
		const lastSeen = await getSyncState(connection.getUrl());
		return {
			lastSeen: lastSeen ?? null,
			warm: shouldSkipColdBootstrap(pub, pub, lastSeen),
			caughtUpCount,
		};
	},
	async incrementalStart(msg) {
		caughtUpCount = 0;
		syncCtl?.stop();
		let resolveCaught;
		const caught = new Promise((resolve) => {
			resolveCaught = resolve;
		});
		syncCtl = await startIncrementalSync(connection, pub, {
			caughtUpTimeoutMs: msg.timeoutMs,
			verifyBatch,
			onCaughtUp() {
				caughtUpCount += 1;
				resolveCaught();
			},
		});
		await Promise.race([
			caught,
			new Promise((_, reject) => setTimeout(() => reject(new Error("onCaughtUp не пришёл")), msg.timeoutMs + 2000)),
		]);
		const lastSeen = await getSyncState(connection.getUrl());
		return { lastSeen: lastSeen ?? null, caughtUpCount };
	},
	async incrementalStop() {
		syncCtl?.stop();
		syncCtl = null;
		const lastSeen = await getSyncState(connection.getUrl());
		return { lastSeen: lastSeen ?? null, caughtUpCount };
	},
	async ownEventCount() {
		return db.table("events").where("pubkey").equals(pub).count();
	},
	async publishNote(msg) {
		const event = sign({ kind: 1, content: msg.content, tags: [], created_at: msg.createdAt ?? Math.floor(Date.now() / 1000) }, priv);
		const result = await publish(event);
		return { ok: result.ok === true, id: event.id, reason: result.reason ?? "" };
	},
	async publishSilent() {
		const event = sign({ kind: 1, content: "тихо", tags: [], created_at: Math.floor(Date.now() / 1000) }, priv);
		try {
			const result = await publish(event);
			return { ok: result.ok === true, reason: result.reason ?? "" };
		} catch (err) {
			return { ok: false, reason: err.message };
		}
	},
	async notes() {
		const events = await fetchEvents({ authors: [pub], kinds: [1] });
		return events.map((event) => event.content).sort();
	},
	async createChannel(msg) {
		const created = await createChannel(pub, priv, dbKey, { name: msg.name, description: "", rules: "" }, [], publish);
		channelId = created.channelId;
		const row = fromEncryptedRow(await db.table("channels").get([pub, channelId]), dbKey);
		channelTopic = row.channelTopic;
		return { channelId, channelTopic };
	},
	async takeChannel(msg) {
		channelId = msg.channelId;
		channelTopic = msg.channelTopic;
		const grants = await fetchEvents({ authors: [pub], kinds: [30053], "#p": [pub] });
		for (const event of grants) await receiveChannelKeyGrant(pub, priv, dbKey, pub, event);
		const metas = await fetchEvents({ authors: [pub], kinds: [30060], "#h": [channelTopic] });
		for (const event of metas) await receiveChannelMetadata(pub, dbKey, event);
		const row = await db.table("channels").get([pub, channelId]);
		return { hasChannel: Boolean(row), grants: grants.length, metas: metas.length };
	},
	async publishPost(msg) {
		const { postId } = await createDraftPost(pub, dbKey, channelId, { text: msg.text, attachments: [] });
		await publishPost(pub, priv, dbKey, postId, publish);
		return { postId };
	},
	async deletePost(msg) {
		await deletePost(pub, priv, msg.postId, publish);
		return true;
	},
	async ingestDeletionThenPost() {
		const deletions = await fetchEvents({ authors: [pub], kinds: [5] });
		const deletionResults = [];
		for (const event of deletions) deletionResults.push(await receivePostDeletion(pub, dbKey, event));
		const posts = await fetchEvents({ authors: [pub], kinds: [30061], "#h": [channelTopic] });
		let applied = 0;
		for (const event of posts) if (await receivePost(pub, dbKey, event)) applied += 1;
		return { deletions: deletions.length, deletionResults, posts: posts.length, applied };
	},
	async postState(msg) {
		const post = await getPost(pub, dbKey, msg.postId);
		const tomb = await db.table("postTombstones").get([pub, msg.postId]);
		const due = await listDueRecords(pub, dbKey);
		return {
			text: post?.text ?? null,
			dueAt: post?.dueAt ?? null,
			done: post?.done ?? null,
			deleted: post === null,
			tombstone: Boolean(tomb),
			dueIds: due.map((record) => record.id),
		};
	},
	async addComment(msg) {
		const { commentId } = await addComment(pub, priv, dbKey, channelId, msg.postId, msg.postId, msg.text, [], publish);
		return { commentId };
	},
	async republishComment(msg) {
		const row = fromEncryptedRow(await db.table("channels").get([pub, channelId]), dbKey);
		const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([pub, channelId]), dbKey);
		const keyRow = fromEncryptedRow(await db.table("channelKeys").get([pub, channelId, meta.currentVersion]), dbKey);
		const content = encryptChannelContent(
			JSON.stringify({ postId: msg.postId, parentId: msg.postId, text: msg.text, attachments: [] }),
			keyRow.channelKey,
			meta.currentVersion,
		);
		const event = sign(
			{
				kind: 30062,
				content,
				tags: [
					["d", `${msg.postId}:${msg.commentId}`],
					["h", row.channelTopic],
				],
				created_at: msg.createdAt,
			},
			priv,
		);
		const result = await publish(event);
		return { ok: result.ok === true, id: event.id, createdAt: event.created_at };
	},
	async ingestComments() {
		const events = await fetchEvents({ authors: [pub], kinds: [30062], "#h": [channelTopic] });
		let applied = 0;
		for (const event of events) if (await receiveComment(pub, dbKey, event)) applied += 1;
		return { fetched: events.length, applied };
	},
	async applyComment(msg) {
		const applied = await receiveComment(pub, dbKey, msg.event);
		const row = await commentRow(msg.commentId);
		return { applied, ...row };
	},
	async commentState(msg) {
		return commentRow(msg.commentId);
	},
	async sendChat(msg) {
		const { messageId } = await sendChannelMessage(pub, priv, dbKey, channelId, msg.text, [], publish);
		return { messageId };
	},
	async republishChat(msg) {
		const row = fromEncryptedRow(await db.table("channels").get([pub, channelId]), dbKey);
		const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([pub, channelId]), dbKey);
		const keyRow = fromEncryptedRow(await db.table("channelKeys").get([pub, channelId, meta.currentVersion]), dbKey);
		const content = encryptChannelContent(JSON.stringify({ text: msg.text, attachments: [] }), keyRow.channelKey, meta.currentVersion);
		const event = sign(
			{
				kind: 30063,
				content,
				tags: [
					["d", `${channelId}:${msg.messageId}`],
					["h", row.channelTopic],
				],
				created_at: msg.createdAt,
			},
			priv,
		);
		await publish(event);
		return { id: event.id, createdAt: event.created_at };
	},
	async ingestChat() {
		const events = await fetchEvents({ authors: [pub], kinds: [30063], "#h": [channelTopic] });
		let applied = 0;
		for (const event of events) if (await receiveChannelMessage(pub, dbKey, event)) applied += 1;
		return { fetched: events.length, applied };
	},
	async applyChat(msg) {
		const applied = await receiveChannelMessage(pub, dbKey, msg.event);
		return { applied, ...(await chatRow(msg.messageId)) };
	},
	async chatState(msg) {
		return chatRow(msg.messageId);
	},
	async saveDraft(msg) {
		const key = msg.key ?? newPostDraftKey(channelId);
		await savePostDraft(pub, dbKey, key, { text: msg.text, title: msg.title ?? "" }, Date.now(), msg.sync ? syncArgs() : null);
		return { key };
	},
	async ingestDrafts() {
		const events = await fetchEvents({ authors: [pub], kinds: [30081] });
		let applied = 0;
		for (const event of events) if (await foldPostDraft(pub, dbKey, event, priv)) applied += 1;
		return { fetched: events.length, applied };
	},
	async draftText(msg) {
		const draft = await getPostDraft(pub, dbKey, msg.key);
		return draft ? { text: draft.text, title: draft.title } : null;
	},
	async draftDue(msg) {
		const { postId } = await createDraftPost(pub, dbKey, channelId, { text: msg.text, attachments: [] });
		await setPostDue(pub, postId, msg.dueAt, msg.sync === false ? null : syncArgs());
		const raw = await db.table("posts").get([pub, postId]);
		return { postId, status: raw?.status ?? null, dueAt: raw?.dueAt ?? null };
	},
	async setDue(msg) {
		try {
			await setPostDue(pub, msg.postId, msg.dueAt, msg.sync ? syncArgs() : null);
			return { threw: false };
		} catch (err) {
			return { threw: true, message: err.message };
		}
	},
	async setDone(msg) {
		await setPostDone(pub, msg.postId, msg.done, msg.sync ? syncArgs() : null);
		return true;
	},
	async ingestMarkers(msg) {
		const events = await fetchEvents({ authors: [pub], kinds: [30082] });
		for (const event of events) await foldPostMarker(pub, dbKey, event, priv);
		const marker = msg.postId ? await db.table("postMarkers").get([pub, msg.postId]) : null;
		const row = msg.postId ? await db.table("posts").get([pub, msg.postId]) : null;
		return { fetched: events.length, markerDue: marker?.dueAt ?? null, hasRow: Boolean(row) };
	},
	async publishMirrors() {
		const mirrorKey = deriveMirrorKey(deriveMasterSecret(priv));
		const ids = [];
		for (let i = 1; i <= 3; i += 1) {
			const event = sign(
				buildMirrorEvent(
					{
						text: `зеркало ${i}`,
						lamportTs: i,
						senderPubkey: pub,
						contactPubkey: "b".repeat(64),
						msgId: `m${i}${"c".repeat(30)}`,
					},
					mirrorKey,
					"ab".repeat(32),
					1_700_000_000 + i,
				),
				priv,
			);
			await publish(event);
			ids.push(event.id);
		}
		return { ids };
	},
	async syncMirrors() {
		const before = await clockValue();
		await syncMirroredHistory(pub, deriveMirrorKey(deriveMasterSecret(priv)), dbKey);
		return { before, after: await clockValue(), messages: await db.table("messages").where("ownerPubkey").equals(pub).count() };
	},
	async resetMirrorRead() {
		processedEventIds.clear();
		await db.table("historyCursor").delete([pub, historyStreamKey("mirror", [pub])]);
		return true;
	},
	async filesInit() {
		dbKeySig.value = dbKey;
		privKeySig.value = priv;
		await initFiles(pub, priv, publish);
		return true;
	},
	async filesFolder(msg) {
		const op = await createFolder(msg.name);
		if (!op?.id) throw new Error("папка не создана");
		await new Promise((resolve) => setTimeout(resolve, 600));
		return { id: op.id };
	},
	async filesNames() {
		const events = await fetchEvents({ authors: [pub], kinds: [3011] });
		await mergeEvents(events);
		await rebuildFilesLog(pub, priv);
		const view = projected.value;
		const ids = view.children.get(ROOT_ID) ?? [];
		return ids.map((id) => view.nodes.get(id)?.displayName).filter(Boolean);
	},
};

process.on("message", async (msg) => {
	try {
		const run = commands[msg.cmd];
		if (!run) throw new Error("нет команды " + msg.cmd);
		const result = await run(msg);
		process.send({ id: msg.id, ok: true, result: result ?? null });
	} catch (err) {
		process.send({ id: msg.id, ok: false, error: err?.stack || String(err) });
	}
});

process.send({ ready: true });
