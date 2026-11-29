// Локальный живой клиент для проверки ugolok.tech. Не входит в npm test
// (шаблон только *.test.js) и не коммитится.
// Запуск из корня репозитория:
//   node --experimental-loader ./tests/harness/node-loader.mjs --no-warnings ./tests/harness/live-probe.mjs
import "fake-indexeddb/auto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RELAY_URL = "wss://relay.ugolok.tech";
const DISPLAY_NAME = "Грок-зонд";
const BIO = "проверка переписки, напиши мне";
const VISIBLE_FOR_SEC = 86400;
const KEY_PATH = path.join(os.homedir(), ".config/ugolok-ops/probe-grok.json");
const LOG_PATH = path.join(os.homedir(), ".grok/long-running-background-tasks/ugolok-probe.log");
const STATUS_PATH = path.join(os.homedir(), ".grok/long-running-background-tasks/ugolok-probe-status.txt");

fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
fs.mkdirSync(path.dirname(KEY_PATH), { recursive: true });

function memStorage() {
	const map = new Map();
	return {
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => map.set(String(key), String(value)),
		removeItem: (key) => map.delete(key),
		clear: () => map.clear(),
		key: (index) => [...map.keys()][index] ?? null,
		get length() {
			return map.size;
		},
	};
}
if (typeof globalThis.localStorage === "undefined") globalThis.localStorage = memStorage();
if (typeof globalThis.sessionStorage === "undefined") globalThis.sessionStorage = memStorage();

const logStream = fs.createWriteStream(LOG_PATH, { flags: "a" });
function filelog(...parts) {
	const line = `${new Date().toISOString()} ${parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ")}`;
	logStream.write(line + "\n");
}
function shout(line) {
	filelog(line);
	process.stdout.write(line + "\n");
}
for (const method of ["log", "info", "debug", "warn", "error"]) {
	console[method] = (...args) => filelog(method, ...args.map((item) => (item instanceof Error ? item.stack || item.message : item)));
}

function summarizeFrame(data) {
	let text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
	let msg;
	try {
		msg = JSON.parse(text);
	} catch {
		return `nonjson ${text.slice(0, 80)}`;
	}
	if (!Array.isArray(msg)) return "not-array";
	const type = msg[0];
	if (type === "EVENT") {
		const event = msg[2] && typeof msg[2] === "object" ? msg[2] : (msg[1] && typeof msg[1] === "object" ? msg[1] : {});
		const sub = typeof msg[1] === "string" ? msg[1] : "publish";
		const pTags = (event.tags || []).filter((tag) => tag[0] === "p").map((tag) => String(tag[1]).slice(0, 8));
		let extra = "";
		if (event.kind === 0 || event.kind === 30073) {
			try {
				const content = JSON.parse(event.content);
				extra = event.kind === 0 ? ` name=${content.name || ""}` : ` visible=${content.visible} until=${content.visibleUntil}`;
			} catch {
				extra = " content=unparsed";
			}
		}
		return `EVENT sub=${sub} kind=${event.kind} id=${String(event.id || "").slice(0, 12)} pk=${String(event.pubkey || "").slice(0, 8)} p=${pTags.join(",")}${extra}`;
	}
	if (type === "OK") return `OK id=${String(msg[1] || "").slice(0, 12)} ok=${msg[2]} ${msg[3] || ""}`.trim();
	if (type === "REQ") return `REQ sub=${msg[1]} ${JSON.stringify(msg.slice(2)).slice(0, 240)}`;
	if (type === "AUTH") return typeof msg[1] === "string" ? "AUTH challenge" : "AUTH event";
	if (type === "EOSE" || type === "CLOSE") return `${type} ${msg[1] || ""}`;
	if (type === "CLOSED" || type === "NOTICE") return `${type} ${msg[1] || ""} ${msg[2] || ""}`.trim();
	return String(type);
}

const OriginalWebSocket = globalThis.WebSocket;
globalThis.WebSocket = function ProbeWebSocket(url, protocols) {
	const ws = protocols === undefined ? new OriginalWebSocket(url) : new OriginalWebSocket(url, protocols);
	filelog(`WS open-attempt ${url}`);
	ws.addEventListener("open", () => filelog(`WS open ${url}`));
	ws.addEventListener("close", (event) => filelog(`WS close ${url} code=${event.code} reason=${event.reason || ""}`));
	ws.addEventListener("error", () => filelog(`WS error ${url}`));
	ws.addEventListener("message", (event) => {
		const line = summarizeFrame(event.data);
		filelog("IN", line);
		if (line.startsWith("OK ") && line.includes(" ok=false")) shout(`ACTION_REQUIRED: relay rejected ${line}`);
		if (line.startsWith("CLOSED") || line.startsWith("NOTICE")) filelog("relay-note", line);
	});
	const send = ws.send.bind(ws);
	ws.send = (data) => {
		filelog("OUT", summarizeFrame(data));
		return send(data);
	};
	return ws;
};
Object.assign(globalThis.WebSocket, OriginalWebSocket);
globalThis.WebSocket.prototype = OriginalWebSocket.prototype;

const { bytesToHex } = await import("@noble/hashes/utils.js");
const { generateSecretKey } = await import("nostr-tools/pure");
const { npubEncode } = await import("nostr-tools/nip19");
const { getPublicKey } = await import("../../src/core/crypto/keys.js");
const { deriveMasterSecret, deriveDbKey } = await import("../../src/core/crypto/derivation.js");
const { encryptAndStore, updateProfile } = await import("../../src/core/crypto/keystore.js");
const { db } = await import("../../src/core/store/database.js");
const { saveUiSettings } = await import("../../src/domain/settings/ui-settings.js");
const { login } = await import("../../src/ui/signals/auth.js");
const { buildAuthEvent } = await import("../../src/core/transport/relay-auth.js");
const { setDeliveryTraceEnabled, getDeliveryTraceRows } = await import("../../src/core/diag/delivery-trace.js");
const {
	ensureConnected,
	publish,
	publishToContact,
	fetchDeviceKeyPackages,
	refreshGroupMessageSubscription,
	nextLamportTick,
	getRelayMembers,
	connState,
} = await import("../../src/ui/signals/transport.js");
const { publishDiscoverySettings } = await import("../../src/domain/discovery/discovery.js");
const { incomingRequests, contacts, acceptContactRequestAction, sendContactRequestAction, discoveryProfiles, profiles } = await import("../../src/ui/signals/contacts.js");
const { sendChatMessageAction } = await import("../../src/ui/signals/chats.js");
const { decode, mlsMessageDecoder } = await import("ts-mls");
const { getChatHistory, isCommitter } = await import("../../src/domain/messaging/chat.js");
const { listInboxRequests } = await import("../../src/domain/messaging/inbox-requests.js");

function loadOrCreateKey() {
	if (fs.existsSync(KEY_PATH)) {
		const saved = JSON.parse(fs.readFileSync(KEY_PATH, "utf8"));
		if (!saved.privKeyHex || saved.privKeyHex.length !== 64) throw new Error("битый файл ключа зонда");
		return saved.privKeyHex;
	}
	const privKeyHex = bytesToHex(generateSecretKey());
	fs.writeFileSync(KEY_PATH, JSON.stringify({ privKeyHex, name: DISPLAY_NAME, createdAt: new Date().toISOString() }) + "\n", { mode: 0o600 });
	try {
		fs.chmodSync(KEY_PATH, 0o600);
	} catch {
		// каталог мог уже задать права
	}
	return privKeyHex;
}

function readBack(privKey, pubkey) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(RELAY_URL);
		const events = [];
		let sawAuth = false;
		let authed = false;
		const timer = setTimeout(() => {
			try { ws.close(); } catch { /* уже закрыт */ }
			reject(new Error("проверка видимости: таймаут ответа реле"));
		}, 20000);
		const request = () => ws.send(JSON.stringify(["REQ", "chk", { authors: [pubkey], kinds: [0, 30073] }]));
		const finish = () => {
			clearTimeout(timer);
			try { ws.close(); } catch { /* уже закрыт */ }
			resolve(events);
		};
		ws.addEventListener("open", () => request());
		ws.addEventListener("error", () => {
			clearTimeout(timer);
			reject(new Error("проверка видимости: сокет реле закрылся с ошибкой"));
		});
		ws.addEventListener("message", (event) => {
			let msg;
			try { msg = JSON.parse(event.data); } catch { return; }
			if (msg[0] === "AUTH" && typeof msg[1] === "string") {
				sawAuth = true;
				ws.send(JSON.stringify(["AUTH", buildAuthEvent(msg[1], RELAY_URL, privKey)]));
				return;
			}
			if (msg[0] === "OK" && msg[2] === true && sawAuth && !authed) {
				authed = true;
				request();
				return;
			}
			if (msg[0] === "EVENT" && msg[1] === "chk" && msg[2]) events.push(msg[2]);
			if (msg[0] === "EOSE" && msg[1] === "chk") {
				const hasProfile = events.some((item) => item.kind === 0);
				const hasDiscovery = events.some((item) => item.kind === 30073);
				if ((hasProfile && hasDiscovery) || !sawAuth || authed) finish();
			}
		});
	});
}

function latestOfKind(events, kind) {
	return events.filter((event) => event.kind === kind).sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))[0];
}

const privKeyHex = loadOrCreateKey();
const privKey = Uint8Array.from(Buffer.from(privKeyHex, "hex"));
const ownerPubkey = bytesToHex(getPublicKey(privKey));
const npub = npubEncode(ownerPubkey);
const dbKey = deriveDbKey(deriveMasterSecret(privKey));
const visibleUntil = Math.floor(Date.now() / 1000) + VISIBLE_FOR_SEC;

filelog(`probe start pubkey=${ownerPubkey} npub=${npub}`);
await db.open();
await encryptAndStore(privKey, "probe-local", ownerPubkey, { login: DISPLAY_NAME });
await updateProfile(ownerPubkey, { bio: BIO });
login(ownerPubkey, DISPLAY_NAME, privKey);
await saveUiSettings(ownerPubkey, privKey, dbKey, { relayUrls: [{ url: RELAY_URL, read: true, write: true }] }, async () => ({ ok: true }));
setDeliveryTraceEnabled(true);

try {
	await ensureConnected(ownerPubkey, privKey, dbKey);
} catch (error) {
	shout(`FAILED: не подключился к ${RELAY_URL}: ${error?.message || error}`);
	process.exit(1);
}
filelog("connected members", getRelayMembers());

try {
	await publishDiscoverySettings(ownerPubkey, privKey, dbKey, {
		visible: true,
		showChannels: false,
		channelIds: [],
		showBio: true,
		showRules: false,
		visibleUntil,
	}, publish);
} catch (error) {
	shout(`FAILED: реле не приняло видимость «Кто здесь»: ${error?.message || error}`);
	process.exit(1);
}

let seen;
try {
	seen = await readBack(privKey, ownerPubkey);
} catch (error) {
	shout(`FAILED: ${error.message}`);
	process.exit(1);
}
const profile = latestOfKind(seen, 0);
const discovery = latestOfKind(seen, 30073);
let profileName = "";
let discoveryBody = null;
try { profileName = JSON.parse(profile?.content || "{}").name || ""; } catch { profileName = ""; }
try { discoveryBody = JSON.parse(discovery?.content || "null"); } catch { discoveryBody = null; }
if (profileName !== DISPLAY_NAME || !discoveryBody?.visible || !(discoveryBody.visibleUntil > Math.floor(Date.now() / 1000))) {
	shout(`FAILED: на реле нет живой карточки name=${profileName} visible=${discoveryBody?.visible} until=${discoveryBody?.visibleUntil}`);
	process.exit(1);
}

fs.writeFileSync(STATUS_PATH, [
	`name=${DISPLAY_NAME}`,
	`pubkey=${ownerPubkey}`,
	`npub=${npub}`,
	`relay=${RELAY_URL}`,
	`visibleUntil=${discoveryBody.visibleUntil}`,
	`pid=${process.pid}`,
].join("\n") + "\n");
shout(`ACTION_REQUIRED: visible name=${DISPLAY_NAME} pubkey=${ownerPubkey} npub=${npub} until=${discoveryBody.visibleUntil}`);

const NAYSY_PUBKEY = "e9d5ba95c6f8dc860bb9498cdfc9cab5214b2a26475ce0cdca2159c19aa8df70";
let naysyRequestSent = true;
let naysyRequestInflight = false;
let naysyWasContact = false;
let naysyAnnouncedVisible = false;
let chatOnce = false;
const acceptedThisSession = new Set();
const greeted = new Set();
const replied = new Set();
const seenMessageState = new Set();
const seenInbox = new Set();
const acceptInflight = new Set();
let traceCursor = 0;
let lastConn = connState.value;
let ticking = false;
let ready = false;

function drainTrace() {
	const rows = getDeliveryTraceRows();
	for (; traceCursor < rows.length; traceCursor += 1) {
		const row = rows[traceCursor];
		const line = `trace ${row.stage} ${JSON.stringify(row.detail || {})}`;
		filelog(line);
		const emptyDrain = row.stage === "drain.start" || (row.stage === "drain.done" && (row.detail?.sentCount ?? 0) === 0 && (row.detail?.finalFailures ?? 0) === 0);
		if (ready && row.stage !== "relay.state" && !String(row.stage).startsWith("ownkp.") && !emptyDrain) {
			shout(`ACTION_REQUIRED: ${line}`);
		}
	}
}
drainTrace();
ready = true;

function keyPackageLifetime(wireBytes) {
	const decoded = decode(mlsMessageDecoder, wireBytes);
	const lifetime = decoded?.keyPackage?.leafNode?.lifetime;
	if (!lifetime) return null;
	return { notBefore: Number(lifetime.notBefore), notAfter: Number(lifetime.notAfter) };
}

async function fetchUnexpiredKeyPackages(pubkey) {
	const devices = await fetchDeviceKeyPackages(pubkey);
	const now = Math.floor(Date.now() / 1000);
	const live = new Map();
	let skipped = 0;
	for (const [deviceId, entry] of devices) {
		let lifetime = null;
		try {
			lifetime = keyPackageLifetime(entry.wireBytes);
		} catch {
			skipped += 1;
			continue;
		}
		if (!lifetime || now < lifetime.notBefore || now > lifetime.notAfter) {
			skipped += 1;
			continue;
		}
		live.set(deviceId, entry);
	}
	shout(`ACTION_REQUIRED: key packages total=${devices.size} live=${live.size} expired=${skipped}`);
	if (live.size === 0) throw new Error("нет KeyPackage с живым сроком");
	return live;
}

async function sendText(peer, text) {
	const lamportTs = await nextLamportTick(ownerPubkey);
	const result = await sendChatMessageAction(
		ownerPubkey,
		privKey,
		dbKey,
		peer,
		text,
		lamportTs,
		(event) => publishToContact(event, peer),
		fetchUnexpiredKeyPackages,
		refreshGroupMessageSubscription,
	);
	return result || { status: "sent-or-unknown" };
}

async function tick() {
	if (connState.value !== lastConn) {
		const previous = lastConn;
		lastConn = connState.value;
		filelog(`conn ${previous} -> ${lastConn}`);
		if (previous === "connected" && lastConn !== "connected") {
			shout(`ACTION_REQUIRED: relay connection ${previous} -> ${lastConn}`);
		}
	}

	const naysyIsContact = contacts.value.includes(NAYSY_PUBKEY);
	if (naysyIsContact !== naysyWasContact) {
		shout(`ACTION_REQUIRED: naysy contact ${naysyWasContact ? "yes" : "no"} -> ${naysyIsContact ? "yes" : "no"}`);
		naysyWasContact = naysyIsContact;
	}
	if (naysyIsContact && !chatOnce) {
		chatOnce = true;
		try {
			const result = await sendText(NAYSY_PUBKEY, "Привет. Это Грок-зонд, проверяю, доходит ли сообщение.");
			shout(`ACTION_REQUIRED: chat send result=${JSON.stringify(result)}`);
		} catch (error) {
			shout(`ACTION_REQUIRED: chat send failed ${error?.message || error}`);
		}
	}
	const naysyCard = discoveryProfiles.value.find((row) => row.pubkey === NAYSY_PUBKEY);
	if (naysyCard && !naysyAnnouncedVisible) {
		naysyAnnouncedVisible = true;
		shout(`ACTION_REQUIRED: naysy visible name=${profiles.value[NAYSY_PUBKEY]?.name || ""} until=${naysyCard.visibleUntil}`);
	}
	// Повтор старой заявки после удаления сажает состояние во входящие, и
	// «отправить заявку» из этого состояния публикует принятие, не новую заявку.
	// Сначала снимаем это, потом шлём настоящий запрос.
	if (!naysyRequestSent && !naysyRequestInflight && Date.now() >= naysySendAfter) {
		naysyRequestInflight = true;
		try {
			if (naysyIsContact) {
				shout("ACTION_REQUIRED: drop stale naysy contact before a real request");
				const { removeContactAction } = await import("../../src/ui/signals/contacts.js");
				await removeContactAction(NAYSY_PUBKEY);
			} else if (incomingRequests.value.some((row) => row.peerPubkey === NAYSY_PUBKEY)) {
				shout("ACTION_REQUIRED: reject replayed naysy request before a real request");
				const { rejectContactRequestAction } = await import("../../src/ui/signals/contacts.js");
				await rejectContactRequestAction(NAYSY_PUBKEY);
			}
			await sendContactRequestAction(NAYSY_PUBKEY, "");
			naysyRequestSent = true;
			shout("ACTION_REQUIRED: outgoing contact request sent to naysy");
		} catch (error) {
			shout(`ACTION_REQUIRED: contact request failed ${error?.message || error}`);
		} finally {
			naysyRequestInflight = false;
		}
	}

	for (const request of incomingRequests.value) {
		const peer = request.peerPubkey;
		if (peer === NAYSY_PUBKEY) continue;
		if (!peer || contacts.value.includes(peer) || acceptInflight.has(peer) || acceptedThisSession.has(peer)) continue;
		acceptInflight.add(peer);
		const committer = isCommitter(ownerPubkey, peer) ? "me" : "them";
		shout(`ACTION_REQUIRED: incoming contact request peer=${peer} greeting=${JSON.stringify(request.greeting || "")} committer=${committer}`);
		try {
			await acceptContactRequestAction(peer);
			acceptedThisSession.add(peer);
			shout(`ACTION_REQUIRED: accepted contact peer=${peer} state=${contacts.value.includes(peer) ? "CONTACT" : "not-yet-in-signal"} committer=${committer}`);
		} catch (error) {
			shout(`ACTION_REQUIRED: accept failed peer=${peer} ${error?.message || error}`);
		} finally {
			acceptInflight.delete(peer);
		}
	}

	for (const peer of []) {
		if (greeted.has(peer)) continue;
		greeted.add(peer);
		try {
			const result = await sendText(peer, "Привет, это Грок-зонд. Я на связи и смотрю, как устанавливается переписка.");
			shout(`ACTION_REQUIRED: hello send peer=${peer} result=${JSON.stringify(result)}`);
		} catch (error) {
			shout(`ACTION_REQUIRED: hello send failed peer=${peer} ${error?.message || error}`);
		}
	}

	for (const peer of new Set([...acceptedThisSession, ...contacts.value])) {
		let history = [];
		try {
			history = await getChatHistory(ownerPubkey, peer, dbKey);
		} catch (error) {
			filelog("history error", peer, error?.message || error);
			continue;
		}
		for (const row of history) {
			const key = row.msgId || row.id || `${row.lamportTs}:${row.senderPubkey}`;
			const stamp = `${peer}:${key}:${row.status}:${row.ctl ? 1 : 0}`;
			if (seenMessageState.has(stamp)) continue;
			seenMessageState.add(stamp);
			const preview = String(row.text || "").replace(/\s+/g, " ").slice(0, 140);
			shout(`ACTION_REQUIRED: message peer=${peer.slice(0, 8)} sender=${row.senderPubkey === ownerPubkey ? "me" : "them"} status=${row.status} ctl=${!!row.ctl} text=${JSON.stringify(preview)}`);
			if (row.senderPubkey !== ownerPubkey && !row.ctl && !replied.has(key) && replied.size < 30) {
				replied.add(key);
				try {
					const result = await sendText(peer, `Вижу: «${preview.slice(0, 80)}»`);
					shout(`ACTION_REQUIRED: reply send peer=${peer} result=${JSON.stringify(result)}`);
				} catch (error) {
					shout(`ACTION_REQUIRED: reply failed peer=${peer} ${error?.message || error}`);
				}
			}
		}
	}

	try {
		const parked = await listInboxRequests(ownerPubkey, dbKey);
		for (const row of parked) {
			if (seenInbox.has(row.senderPubkey)) continue;
			seenInbox.add(row.senderPubkey);
			shout(`ACTION_REQUIRED: welcome parked in inbox sender=${row.senderPubkey} createdAt=${row.createdAt} gen=${row.generation}`);
		}
	} catch (error) {
		filelog("inbox error", error?.message || error);
	}

	try {
		const groups = await db.table("mlsGroups").where("ownerPubkey").equals(ownerPubkey).count();
		const pendingRows = await db.table("pendingOutgoingMessages").toArray();
		const pending = pendingRows.filter((row) => row.ownerPubkey === ownerPubkey).length;
		const marker = `${groups}:${pending}`;
		if (!tick.groupsReady) {
			tick.groupsReady = true;
			tick.lastGroups = marker;
			filelog(`local groups=${groups} queued=${pending}`);
		} else if (marker !== tick.lastGroups) {
			tick.lastGroups = marker;
			shout(`ACTION_REQUIRED: local groups=${groups} queued=${pending}`);
		}
	} catch (error) {
		filelog("group count error", error?.message || error);
	}

	drainTrace();
}
tick.lastGroups = "";

setInterval(() => {
	if (ticking) return;
	ticking = true;
	tick().catch((error) => shout(`ACTION_REQUIRED: tick error ${error?.stack || error}`)).finally(() => {
		ticking = false;
	});
}, 1000);

process.on("unhandledRejection", (error) => {
	shout(`FAILED: unhandled ${error?.stack || error}`);
});
filelog("probe loop running");
