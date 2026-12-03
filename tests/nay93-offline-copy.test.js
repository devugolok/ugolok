// NAY-93 этап 1. Два разных отказа, не одна ошибка:
// — издателя нет (настоящий обрыв до отправки) → errors.noConnection, «ничего не отправлено»;
// — сокет ещё «жив», EVENT ушёл, OK не пришёл → таймаут подтверждения, другой текст;
// — сокет уже закрыт посреди ожидания → обрыв, третий текст.
// Сырой русский message издателя на английском экране показываться не должен.
// Комментарий в базу пишется только после OK — отказ не выглядит доставкой.
import "fake-indexeddb/auto";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getPublicKey } from "../src/core/crypto/keys.js";
import { createRelayConnection } from "../src/core/transport/relay-pool.js";
import { createPublisher } from "../src/core/transport/publisher.js";
import { db } from "../src/core/store/database.js";
import { createChannel } from "../src/domain/content/channel.js";
import { addComment } from "../src/domain/content/comments.js";
import { publish } from "../src/ui/signals/transport/outbox-bridge.js";
import { errorMessage, setLocale } from "../src/ui/signals/i18n.js";

const ALICE_PRIV = new Uint8Array(32).fill(1);
const ALICE_PUB = bytesToHex(getPublicKey(ALICE_PRIV));
const DB_KEY = new Uint8Array(32).fill(9);

before(async () => {
	await db.open();
});

after(() => {
	db.close();
});

class FakeWebSocket {
	static instances = [];
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		this.sent = [];
		FakeWebSocket.instances.push(this);
	}
	send(data) {
		this.sent.push(JSON.parse(data));
	}
	close() {
		this.readyState = 3;
		this.onclose?.({});
	}
	_open() {
		this.readyState = 1;
		this.onopen?.({});
	}
}

function setupConnected() {
	FakeWebSocket.instances = [];
	const conn = createRelayConnection("ws://test", { WebSocketImpl: FakeWebSocket });
	conn.connect();
	FakeWebSocket.instances[0]._open();
	return { conn, ws: FakeWebSocket.instances[0] };
}

function ev(id) {
	return { id, kind: 1, created_at: 1, tags: [], content: "", pubkey: "pk", sig: "sig" };
}

function assertNoDevLeak(shown) {
	assert.equal(/[А-Яа-яЁё]/.test(shown), false, shown);
	assert.equal(/publisher:|eventId=|ensureConnected|вызовите|реле:/.test(shown), false, shown);
}

test("NAY-93: живой сокет без OK, обрыв сокета и отсутствие издателя — три разных английских текста", async (t) => {
	setLocale("en");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { conn, ws } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 0, batchSize: 1, timeoutMs: 1000 });

	const timeoutPromise = pub.publish(ev("ack"));
	assert.equal(ws.sent.length, 1, "EVENT ушёл, сокет для клиента жив");
	t.mock.timers.tick(1000);
	const timeoutErr = await timeoutPromise.then(
		() => {
			throw new Error("таймаут должен отклонить публикацию");
		},
		(err) => err,
	);
	assert.equal(timeoutErr.name, "PublisherError");
	assert.equal(timeoutErr.code, "timeout");
	const timeoutShown = errorMessage(timeoutErr);
	assertNoDevLeak(timeoutShown);
	assert.match(timeoutShown, /not saved as sent/);
	assert.equal(timeoutShown.includes("Nothing was sent."), false, timeoutShown);

	const { conn: live } = setupConnected();
	const dropping = createPublisher(live, { batchWindowMs: 0, batchSize: 1, timeoutMs: 15000 });
	const dropPromise = dropping.publish(ev("drop"));
	dropping.rejectAll("disconnected", "реле: связь потеряна");
	const dropErr = await dropPromise.then(
		() => {
			throw new Error("обрыв должен отклонить публикацию");
		},
		(err) => err,
	);
	assert.equal(dropErr.code, "disconnected");
	const dropShown = errorMessage(dropErr);
	assertNoDevLeak(dropShown);
	assert.match(dropShown, /connection dropped/i);
	assert.notEqual(dropShown, timeoutShown);

	await assert.rejects(publish({ id: "none", tags: [] }), (err) => {
		assert.equal(err.key, "errors.noConnection");
		const shown = errorMessage(err);
		assert.equal(shown, "No connection. Nothing was sent.");
		assert.notEqual(shown, timeoutShown);
		assert.notEqual(shown, dropShown);
		assertNoDevLeak(shown);
		return true;
	});

	setLocale("ru");
	const ruTimeout = errorMessage(timeoutErr);
	const ruDrop = errorMessage(dropErr);
	assert.equal(/publisher:|ensureConnected|eventId=/.test(ruTimeout), false, ruTimeout);
	assert.equal(/publisher:|ensureConnected/.test(ruDrop), false, ruDrop);
	assert.notEqual(ruTimeout, ruDrop);
	assert.notEqual(ruTimeout, "Нет соединения. Ничего не отправлено.");
	assert.match(ruTimeout, /не сохранено/);
	assert.match(ruDrop, /оборвалась/);

	t.mock.timers.reset();
	setLocale("en");
});

test("NAY-93: таймаут подтверждения не записывает комментарий как отправленный", { timeout: 5000 }, async () => {
	await db.table("channels").clear();
	await db.table("channelKeys").clear();
	await db.table("channelKeyMeta").clear();
	await db.table("comments").clear();
	const { channelId } = await createChannel(
		ALICE_PUB,
		ALICE_PRIV,
		DB_KEY,
		{ name: "К", description: "d", rules: "" },
		[],
		async () => ({ ok: true }),
	);
	const { conn } = setupConnected();
	const pub = createPublisher(conn, { batchWindowMs: 0, batchSize: 1, timeoutMs: 30 });
	// publisher.js снимает дедлайн с цикла (unref). Если этот тест — единственное,
	// что его держит, Node вправе не выполнить таймер вообще: промис висит, а
	// node:test снимает его как cancelledByParent (тот же класс, что
	// tests/deadline.test.js, deploy-test run 207). На GitHub и deploy-test
	// 20.11.2026 так и было. Якорь с ref оставляет сроку сработать.
	const hold = setInterval(() => {}, 1000);
	try {
		await assert.rejects(addComment(ALICE_PUB, ALICE_PRIV, DB_KEY, channelId, "post-1", "post-1", "offline-try", [], (event) => pub.publish(event)), (err) => {
			assert.equal(err.code, "timeout");
			setLocale("en");
			const shown = errorMessage(err);
			assert.equal(shown.includes("offline-try"), false);
			assert.match(shown, /not saved as sent/);
			return true;
		});
		assert.equal(await db.table("comments").count(), 0);
	} finally {
		clearInterval(hold);
	}
});
