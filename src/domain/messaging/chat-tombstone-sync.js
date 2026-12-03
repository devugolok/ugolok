// NAY-77. Надгробие удалённого чата раньше жило только в локальной базе.
// Переустановка её стирала, и зеркало реле снова накатывало старую переписку
// и старую заявку. На аккаунт — одно replaceable-событие kind 30080,
// зашифрованное себе: список «контакт, группа, момент удаления». Его
// поднимают до проигрывания истории. Слияние по каждому контакту отдельно:
// побеждает больший момент, чужое удаление другого чата не затирается.
import { db } from "../../core/store/database.js";
import { sign } from "../../core/crypto/sign.js";
import { getPublicKey } from "../../core/crypto/keys.js";
import { encrypt as nip44Encrypt, decrypt as nip44Decrypt, MAX_PLAINTEXT_BYTES } from "../../core/crypto/nip44.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { deriveMasterSecret, opaqueDTag } from "../../core/crypto/derivation.js";
import { pickLatest } from "../../core/sync/lww.js";
import { publishDurably } from "../../core/store/outbox.js";
import { fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { KIND_CHAT_TOMBSTONES } from "../events/kinds.js";
import { putChatTombstone, groupIsOldDeletedChat } from "./chat-tombstone.js";
import { computeGroupId } from "./chat.js";

const HEX64 = /^[0-9a-f]{64}$/;
const LOGICAL_KEY = "tombstones";

function dTag(privKey) {
	return opaqueDTag(deriveMasterSecret(privKey), KIND_CHAT_TOMBSTONES, LOGICAL_KEY);
}

export function tombstoneItemsFromRows(rows) {
	const byContact = new Map();
	for (const row of rows ?? []) {
		const contact = String(row.contactPubkey ?? row.c ?? "").toLowerCase();
		const deletedAt = Number(row.deletedAt ?? row.t);
		if (!HEX64.test(contact) || !Number.isInteger(deletedAt) || deletedAt <= 0) continue;
		let groupId = String(row.groupId ?? row.g ?? "").toLowerCase();
		if (!HEX64.test(groupId)) groupId = "";
		const generation = Number(row.generation ?? row.n);
		const gen = Number.isInteger(generation) && generation > 0 ? generation : 0;
		const prev = byContact.get(contact);
		if (!prev) {
			byContact.set(contact, { c: contact, g: groupId, t: deletedAt, n: gen });
			continue;
		}
		if (deletedAt > prev.t) {
			prev.t = deletedAt;
			if (groupId) prev.g = groupId;
		} else if (!prev.g && groupId) {
			prev.g = groupId;
		}
		if (gen > prev.n) prev.n = gen;
	}
	return [...byContact.values()]
		.sort((a, b) => (a.c < b.c ? -1 : 1))
		.map((item) => (item.n > 0 ? item : { c: item.c, g: item.g, t: item.t }));
}

export function mergeTombstoneItems(a, b) {
	return tombstoneItemsFromRows([...(a ?? []), ...(b ?? [])]);
}

function packItems(items) {
	let list = items.slice();
	let text = JSON.stringify({ v: 1, items: list });
	while (new TextEncoder().encode(text).length > MAX_PLAINTEXT_BYTES && list.length > 1) {
		let oldest = 0;
		for (let i = 1; i < list.length; i++) if (list[i].t < list[oldest].t) oldest = i;
		list = list.filter((_, i) => i !== oldest);
		text = JSON.stringify({ v: 1, items: list });
	}
	return text;
}

export function buildChatTombstoneEvent(privKey, items, createdAt = Math.floor(Date.now() / 1000)) {
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	const content = nip44Encrypt(packItems(tombstoneItemsFromRows(items)), privKey, ownPubHex);
	return sign({ kind: KIND_CHAT_TOMBSTONES, content, tags: [["d", dTag(privKey)]], created_at: createdAt }, privKey);
}

export function parseChatTombstoneEvent(event, privKey) {
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	const plaintext = nip44Decrypt(event.content, privKey, event.pubkey || ownPubHex);
	const body = JSON.parse(plaintext);
	return tombstoneItemsFromRows(body?.items);
}

export function tombstonesAhead(localItems, remoteItems) {
	const remote = new Map(tombstoneItemsFromRows(remoteItems).map((item) => [item.c, item.t]));
	for (const item of tombstoneItemsFromRows(localItems)) {
		if ((remote.get(item.c) ?? 0) < item.t) return true;
	}
	return false;
}

async function loadLocalItems(ownerPubkey) {
	const rows = await db.table("chatTombstones").where("ownerPubkey").equals(ownerPubkey).toArray();
	return tombstoneItemsFromRows(rows.map((row) => ({ c: row.contactPubkey, g: row.groupId, t: row.deletedAt, n: row.generation })));
}

async function writeItems(ownerPubkey, items) {
	for (const item of items) {
		const groupId = item.g || bytesToHex(computeGroupId(ownerPubkey, item.c));
		const current = await db.table("chatTombstones").get([ownerPubkey, item.c]);
		const deletedAt = Math.max(Number(current?.deletedAt) || 0, item.t);
		const generation = Math.max(Number(current?.generation) || 0, Number(item.n) || 0);
		const unchanged = current && Number(current.deletedAt) === deletedAt && (Number(current.generation) || 0) === generation && current.groupId;
		if (!unchanged) {
			await putChatTombstone({
				ownerPubkey,
				contactPubkey: item.c,
				groupId: item.g || current?.groupId || groupId,
				deletedAt,
				...(generation > 0 ? { generation } : {}),
			});
		}
		if (generation > 0) {
			const genRow = await db.table("chatGeneration").get([ownerPubkey, item.c]);
			if (generation > (Number(genRow?.generation) || 0)) {
				await db.table("chatGeneration").put({ ownerPubkey, contactPubkey: item.c, generation });
			}
		}
	}
}

async function purgeCovered(ownerPubkey, dbKey, items) {
	let purged = 0;
	for (const item of items) {
		const messages = await db.table("messages").where("[ownerPubkey+chatId]").equals([ownerPubkey, item.c]).toArray();
		for (const raw of messages) {
			let sentAt = 0;
			try {
				sentAt = Number(fromEncryptedRow(raw, dbKey).sentAt) || 0;
			} catch {
				continue;
			}
			if (sentAt <= item.t) {
				await db.table("messages").delete(raw.seq);
				purged++;
			}
		}
		let hasNewer = false;
		const left = await db.table("messages").where("[ownerPubkey+chatId]").equals([ownerPubkey, item.c]).toArray();
		for (const raw of left) {
			try {
				const sentAt = fromEncryptedRow(raw, dbKey).sentAt;
				if (typeof sentAt === "number" && sentAt > item.t) hasNewer = true;
			} catch {
				// битую строку новым сообщением не считаем
			}
		}
		const activity = await db.table("chatActivity").get([ownerPubkey, item.c]);
		if (activity && (!hasNewer || Number(activity.lastAt) <= item.t)) {
			await db.table("chatActivity").delete([ownerPubkey, item.c]);
			purged++;
		}
		const inbox = await db.table("inboxRequests").get([ownerPubkey, item.c]);
		if (inbox) {
			const at = Number(inbox.createdAt) || 0;
			const gen = Number(inbox.generation) || 0;
			const floor = Math.max(Number(item.n) || 0, Number((await db.table("chatGeneration").get([ownerPubkey, item.c]))?.generation) || 0);
			const legacy = !(Number(item.n) > 0) && floor === 0;
			if (at <= item.t || gen <= floor || legacy) {
				await db.table("inboxRequests").delete([ownerPubkey, item.c]);
				purged++;
			}
		}
		const info = {
			tomb: { deletedAt: item.t, ...(Number(item.n) > 0 ? { generation: item.n } : {}) },
			floor: Math.max(Number(item.n) || 0, Number((await db.table("chatGeneration").get([ownerPubkey, item.c]))?.generation) || 0),
		};
		const groups = await db.table("mlsGroups").where("ownerPubkey").equals(ownerPubkey).toArray();
		for (const raw of groups) {
			let group;
			try {
				group = fromEncryptedRow(raw, dbKey);
			} catch {
				continue;
			}
			if (group.contactPubkey !== item.c) continue;
			if (!groupIsOldDeletedChat(info, group, hasNewer)) continue;
			await db.table("mlsGroups").delete([ownerPubkey, raw.groupId]);
			purged++;
		}
	}
	return purged;
}

export async function publishChatTombstones(ownerPubkey, privKey, dbKey, publish) {
	if (!privKey || typeof publish !== "function") return null;
	const items = await loadLocalItems(ownerPubkey);
	if (items.length === 0) return null;
	const event = buildChatTombstoneEvent(privKey, items);
	try {
		await publishDurably(event, publish, dbKey);
	} catch {
		// локальная копия уже есть; следующий вход догонит
	}
	return event;
}

// remoteEvents === undefined — запрос к реле не удался: читаем локальный кэш
// событий и ничего не публикуем (пустая публикация затёрла бы чужие удаления).
// Пустой массив значит «на реле смотрели, события нет» — локальные надгробия
// можно отправить.
export async function syncChatTombstones(ownerPubkey, privKey, dbKey, publish, remoteEvents) {
	const remoteKnown = remoteEvents !== undefined;
	let events = remoteEvents;
	if (!remoteKnown) {
		try {
			events = await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, KIND_CHAT_TOMBSTONES]).toArray();
		} catch {
			events = [];
		}
	}
	let remoteItems = [];
	let remoteReadable = true;
	if (events?.length > 0) {
		try {
			remoteItems = parseChatTombstoneEvent(pickLatest(events), privKey);
		} catch {
			remoteReadable = false;
		}
	}
	const localItems = await loadLocalItems(ownerPubkey);
	if (!remoteReadable) return { items: localItems, purged: 0, published: false };
	const merged = mergeTombstoneItems(localItems, remoteItems);
	await writeItems(ownerPubkey, merged);
	const purged = dbKey ? await purgeCovered(ownerPubkey, dbKey, merged) : 0;
	let published = false;
	if (remoteKnown && typeof publish === "function" && privKey && tombstonesAhead(merged, remoteItems)) {
		try {
			await publishDurably(buildChatTombstoneEvent(privKey, merged), publish, dbKey);
			published = true;
		} catch {
			published = false;
		}
	}
	return { items: merged, purged, published };
}
