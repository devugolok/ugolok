// NAY-88. Два процесса, у каждого своя IndexedDB, одно реле с честным limit/until.
// Это не два браузера и не два телефона.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sign } from "../src/core/crypto/sign.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { startLimitRelay } from "./integration/nip01-limit-relay.js";

const CLIENT = fileURLToPath(new URL("./integration/nay88-client.js", import.meta.url));
const BASE = 1_600_000_000;

let relay;
let deviceA;
let deviceB;
let priv;
let pub;
let dbKeyHex;
const pending = new Map();
let nextId = 0;

function spawnClient() {
	const child = fork(CLIENT, [], { execArgv: [], stdio: ["ignore", "inherit", "inherit", "ipc"] });
	child.on("message", (msg) => {
		if (!msg.id) return;
		const waiter = pending.get(msg.id);
		if (!waiter) return;
		pending.delete(msg.id);
		waiter(msg);
	});
	return child;
}

function call(child, cmd, payload = {}, ms = 20000) {
	const id = ++nextId;
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			pending.delete(id);
			reject(new Error(`таймаут команды ${cmd}`));
		}, ms);
		pending.set(id, (msg) => {
			clearTimeout(timer);
			if (!msg.ok) reject(new Error(msg.error));
			else resolve(msg.result);
		});
		child.send({ id, cmd, ...payload });
	});
}

function waitReady(child) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("клиент не поднялся")), 30000);
		const onExit = (code) => {
			clearTimeout(timer);
			reject(new Error("клиент вышел сразу: " + code));
		};
		child.once("exit", onExit);
		child.on("message", function onReady(msg) {
			if (!msg.ready) return;
			clearTimeout(timer);
			child.removeListener("message", onReady);
			child.removeListener("exit", onExit);
			resolve();
		});
	});
}

function signedNote(privateKey, content, createdAt) {
	return sign({ kind: 1, content, tags: [], created_at: createdAt }, privateKey);
}

describe("NAY-88 два независимых клиента", { concurrency: 1 }, () => {
before(async () => {
	relay = await startLimitRelay();
	priv = crypto.getRandomValues(new Uint8Array(32));
	pub = bytesToHex(getPublicKey(priv));
	dbKeyHex = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
	deviceA = spawnClient();
	deviceB = spawnClient();
	await Promise.all([waitReady(deviceA), waitReady(deviceB)]);
	const identity = { privKeyHex: bytesToHex(priv), dbKeyHex, url: relay.url };
	await Promise.all([call(deviceA, "start", identity), call(deviceB, "start", identity)]);
});

after(async () => {
	deviceA?.kill();
	deviceB?.kill();
	await relay?.close();
});

test("реле режет limit и включает until, клиент дочитывает 1100 событий без дыр и дублей", async () => {
	relay.reset();
	const seed = new Uint8Array(32).fill(4);
	const seedPub = bytesToHex(getPublicKey(seed));
	const all = [];
	for (let i = 0; i < 1100; i += 1) {
		const event = signedNote(seed, String(i), BASE + i);
		const stored = relay.insert(event);
		assert.equal(stored.ok, true, stored.reason);
		all.push(event);
	}
	const first = relay.query([{ authors: [seedPub], kinds: [1], limit: 500 }]);
	assert.equal(first.length, 500);
	assert.ok(first[0].created_at > first[499].created_at);
	const oldest = first[499].created_at;
	const second = relay.query([{ authors: [seedPub], kinds: [1], until: oldest, limit: 500 }]);
	assert.ok(second.some((event) => event.id === first[499].id), "граница until входит во вторую страницу");
	assert.equal(relay.query([{ authors: [seedPub], kinds: [1], until: oldest - 1, limit: 1 }]).some((event) => event.created_at === oldest), false);

	relay.reqLog.length = 0;
	const got = await call(deviceA, "backfill", { stream: "nay88:long", filter: { authors: [seedPub], kinds: [1] } }, 30000);
	const pageLens = relay.reqLog.map((entry) => entry.ids.length + ":" + (entry.filters[0]?.until ?? "none"));
	assert.equal(got.exhausted, true, JSON.stringify({ pages: got.pages, count: got.count, pageLens }));
	assert.equal(got.count, 1100, JSON.stringify({ pages: got.pages, count: got.count, pageLens }));
	assert.equal(new Set(got.ids).size, 1100);
	const pages = relay.reqLog.filter((entry) => entry.filters.some((filter) => filter.limit === 500));
	assert.ok(pages.length >= 3, "страниц меньше трёх: " + pages.length);
	assert.equal(pages[0].ids.length, 500);
	assert.equal(pages[1].filters[0].until, oldest);
	assert.ok(pages[1].ids.includes(pages[0].ids[pages[0].ids.length - 1]));
	assert.ok(pages.at(-1).ids.length < 500);
});

test("полная секунда сверх limit: клиент останавливается и одно событие этой секунды не доезжает", async () => {
	relay.reset();
	const seed = new Uint8Array(32).fill(5);
	const seedPub = bytesToHex(getPublicKey(seed));
	const ids = [];
	for (let i = 0; i < 501; i += 1) {
		const event = signedNote(seed, "same-" + i, BASE);
		relay.insert(event);
		ids.push(event.id);
	}
	const got = await call(deviceA, "backfill", { stream: "nay88:same-second", filter: { authors: [seedPub], kinds: [1] } }, 20000);
	assert.equal(got.exhausted, true);
	assert.equal(got.count, 500);
	const missing = ids.filter((id) => !got.ids.includes(id));
	assert.equal(missing.length, 1);
});

test("таймаут до EOSE не двигает курсор, поздний EOSE двигает один раз, тёплый вход ещё смотрит старый since", async () => {
	relay.reset();
	for (let i = 0; i < 30; i += 1) relay.insert(signedNote(priv, "tail-" + i, 1_700_000_100 + i));
	relay.state.holdEose = true;
	await call(deviceA, "setSyncState", { lastSeen: 100 });
	const stalled = await call(deviceA, "incrementalStart", { timeoutMs: 300 }, 5000);
	assert.equal(stalled.caughtUpCount, 1);
	assert.equal(stalled.lastSeen, 100);
	const warm = await call(deviceA, "syncState");
	assert.equal(warm.warm, true);
	assert.equal(warm.lastSeen, 100);
	relay.releaseEose();
	await new Promise((resolve) => setTimeout(resolve, 400));
	const after = await call(deviceA, "syncState");
	assert.equal(after.caughtUpCount, 1);
	assert.ok(after.lastSeen > 100, "курсор после EOSE: " + after.lastSeen);
	await call(deviceA, "incrementalStop");
	const stored = await call(deviceA, "ownEventCount");
	assert.equal(stored, 30);
});

test("обрыв сокета и тишина реле: после возврата оба клиента публикуют и видят заметки друг друга", async () => {
	relay.reset();
	await call(deviceA, "setSyncState", { lastSeen: 0 });
	await Promise.all([call(deviceA, "armDisconnectWatch"), call(deviceB, "armDisconnectWatch")]);
	relay.dropSockets();
	await Promise.all([call(deviceA, "waitReconnected"), call(deviceB, "waitReconnected")]);
	relay.state.silent = true;
	const silent = await call(deviceA, "publishSilent");
	assert.equal(silent.ok, false);
	relay.state.silent = false;
	const fromA = await call(deviceA, "publishNote", { content: "от-а" });
	const fromB = await call(deviceB, "publishNote", { content: "от-б" });
	assert.equal(fromA.ok, true);
	assert.equal(fromB.ok, true);
	assert.deepEqual(await call(deviceA, "notes"), ["от-а", "от-б"]);
	assert.deepEqual(await call(deviceB, "notes"), ["от-а", "от-б"]);
});

test("kind 5 раньше строки поста оставляет пост удалённым на втором клиенте", async () => {
	relay.reset();
	const channel = await call(deviceA, "createChannel", { name: "Проверка" });
	const taken = await call(deviceB, "takeChannel", channel);
	assert.equal(taken.hasChannel, true, JSON.stringify(taken));
	const live = await call(deviceA, "publishPost", { text: "живой" });
	const doomed = await call(deviceA, "publishPost", { text: "удаляемый" });
	await call(deviceA, "deletePost", { postId: doomed.postId });
	const ingest = await call(deviceB, "ingestDeletionThenPost");
	assert.ok(ingest.deletions >= 1);
	assert.equal(ingest.deletionResults.some((item) => item.buffered === true || item.applied === true), true);
	const gone = await call(deviceB, "postState", { postId: doomed.postId });
	const kept = await call(deviceB, "postState", { postId: live.postId });
	assert.equal(gone.deleted, true);
	assert.equal(gone.tombstone, true);
	assert.equal(kept.text, "живой");
	assert.equal(kept.deleted, false);
});

test("более новая правка комментария и сообщения чата побеждает на втором клиенте, старая повторная доставка нет", async () => {
	const post = await call(deviceA, "publishPost", { text: "для комментария" });
	const comment = await call(deviceA, "addComment", { postId: post.postId, text: "раз" });
	await call(deviceB, "ingestComments");
	const first = await call(deviceB, "commentState", { commentId: comment.commentId });
	assert.equal(first.text, "раз");
	const events = relay.query([{ kinds: [30062], authors: [pub] }]);
	const v1 = events.find((event) => event.tags.some((tag) => tag[0] === "d" && tag[1].endsWith(comment.commentId)));
	await call(deviceA, "republishComment", { postId: post.postId, commentId: comment.commentId, text: "два", createdAt: v1.created_at + 5 });
	await call(deviceB, "ingestComments");
	const newer = await call(deviceB, "commentState", { commentId: comment.commentId });
	assert.equal(newer.text, "два");
	// Место в треде — createdAt первого приёма, как у сообщения чата ниже.
	assert.equal(newer.createdAt, first.createdAt);
	assert.notEqual(newer.createdAt, v1.created_at + 5);
	const stale = await call(deviceB, "applyComment", { commentId: comment.commentId, event: v1 });
	assert.equal(stale.applied, false);
	assert.equal(stale.text, "два");

	const chat = await call(deviceA, "sendChat", { text: "чат-раз" });
	await call(deviceB, "ingestChat");
	const chatV1 = relay.query([{ kinds: [30063], authors: [pub] }]).find((event) => event.tags.some((tag) => tag[0] === "d" && tag[1].endsWith(chat.messageId)));
	const chatFirst = await call(deviceB, "chatState", { messageId: chat.messageId });
	await call(deviceA, "republishChat", { messageId: chat.messageId, text: "чат-два", createdAt: chatV1.created_at + 5 });
	await call(deviceB, "ingestChat");
	const chatNewer = await call(deviceB, "chatState", { messageId: chat.messageId });
	assert.equal(chatNewer.text, "чат-два");
	assert.equal(chatNewer.createdAt, chatFirst.createdAt);
	const chatStale = await call(deviceB, "applyChat", { messageId: chat.messageId, event: chatV1 });
	assert.equal(chatStale.applied, false);
	assert.equal(chatStale.text, "чат-два");
});

test("повторный догон зеркала 446 не тикает часы Лампорта на втором клиенте", async () => {
	await call(deviceA, "publishMirrors");
	const first = await call(deviceB, "syncMirrors");
	assert.equal(first.messages, 3);
	assert.ok(first.after > first.before);
	await call(deviceB, "resetMirrorRead");
	const second = await call(deviceB, "syncMirrors");
	assert.equal(second.messages, 3);
	assert.equal(second.after, second.before);
	assert.equal(second.after, first.after);
});

test("черновик формы и срок: с sync доезжают, без sync и отказ реле остаются местными", async () => {
	const countsBefore = relay.counts();
	const localOnly = await call(deviceA, "saveDraft", { key: "local-only", text: "только здесь", sync: false });
	assert.equal(relay.counts()[30081] ?? 0, countsBefore[30081] ?? 0);
	const shared = await call(deviceA, "saveDraft", { key: "shared-draft", text: "общий черновик", title: "Заголовок", sync: true });
	await call(deviceB, "ingestDrafts");
	assert.equal(await call(deviceB, "draftText", { key: localOnly.key }), null);
	assert.deepEqual(await call(deviceB, "draftText", { key: shared.key }), { text: "общий черновик", title: "Заголовок" });

	const postsBefore = relay.counts()[30061] ?? 0;
	const markersBefore = relay.counts()[30082] ?? 0;
	const unpublished = await call(deviceA, "draftDue", { text: "не выложен", dueAt: 1_800_000_100 });
	assert.equal(unpublished.status, "draft");
	assert.equal(relay.counts()[30061] ?? 0, postsBefore);
	assert.ok((relay.counts()[30082] ?? 0) > markersBefore);
	const marker = await call(deviceB, "ingestMarkers", { postId: unpublished.postId });
	assert.equal(marker.hasRow, false);
	assert.equal(marker.markerDue, 1_800_000_100);
	assert.equal(marker.fetched >= 1, true);

	const fresh = await call(deviceA, "publishPost", { text: "со сроком" });
	const dueAt = 1_800_000_000;
	await call(deviceA, "setDue", { postId: fresh.postId, dueAt, sync: true });
	await call(deviceB, "ingestDeletionThenPost");
	const withDue = await call(deviceB, "postState", { postId: fresh.postId });
	assert.equal(withDue.dueAt, dueAt);
	assert.ok(withDue.dueIds.includes(fresh.postId));

	await call(deviceA, "setDue", { postId: fresh.postId, dueAt: dueAt + 50, sync: false });
	await call(deviceB, "ingestDeletionThenPost");
	const stillOld = await call(deviceB, "postState", { postId: fresh.postId });
	assert.equal(stillOld.dueAt, dueAt);

	relay.state.rejectPublishes = true;
	const rejected = await call(deviceA, "setDue", { postId: fresh.postId, dueAt: dueAt + 80, sync: true });
	relay.state.rejectPublishes = false;
	assert.equal(rejected.threw, true);
	const authorLocal = await call(deviceA, "postState", { postId: fresh.postId });
	assert.equal(authorLocal.dueAt, dueAt + 80);
	await call(deviceB, "ingestDeletionThenPost");
	const reader = await call(deviceB, "postState", { postId: fresh.postId });
	assert.equal(reader.dueAt, dueAt);

	await call(deviceA, "setDone", { postId: fresh.postId, done: true, sync: true });
	await call(deviceB, "ingestDeletionThenPost");
	const done = await call(deviceB, "postState", { postId: fresh.postId });
	assert.equal(done.done, true);
	assert.equal(done.dueIds.includes(fresh.postId), false);
	// Отвергнутый срок остаётся у автора и не уезжает вместе с «сделано».
	assert.equal(done.dueAt, dueAt);
	assert.equal(authorLocal.dueAt, dueAt + 80);
});

test("журнал файлов с двух клиентов сходится к одним и тем же папкам", async () => {
	relay.reset();
	await call(deviceA, "filesInit");
	await call(deviceB, "filesInit");
	await call(deviceA, "filesFolder", { name: "Север" });
	await call(deviceB, "filesFolder", { name: "Юг" });
	const namesA = await call(deviceA, "filesNames");
	const namesB = await call(deviceB, "filesNames");
	for (const name of ["Север", "Юг"]) {
		assert.ok(namesA.includes(name), namesA.join(","));
		assert.ok(namesB.includes(name), namesB.join(","));
	}
});
});
