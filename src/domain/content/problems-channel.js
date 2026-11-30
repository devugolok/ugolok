// NAY-109. Обычный канал острова, не отдельный тип комнаты.
// От прочих каналов его отличают только три вещи: создаётся сам, когда
// администратор острова входит; админ — тот, кто поставил Уголок на свой VPS
// (pubkey в config.json `adminPubkey` или в сборке BUILD_ADMIN_PUBKEY);
// виден всем, у кого есть профиль на реле этого острова, в «Доступные».
// Ключ раздаётся тем же VIEW-грантом (kind 30053), что и у любого канала.
// Пока администратор не в сети, новый человек грант не получит: подписать
// грант может только ключ администратора. Удаление канала администратором
// остаётся удалением — следующий вход его не воскрешает.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { db } from "../../core/store/database.js";
import { BUILD_ADMIN_PUBKEY } from "../../config.js";
import { getRuntimeConfig } from "../settings/runtime-config.js";
import { fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { createChannel } from "./channel.js";
import { sendViewGrant } from "./channel-access.js";

export const PROBLEMS_CHANNEL_NAME = "Уголок: проблемы и решения";

const HEX64 = /^[0-9a-f]{64}$/;

export function normalizePubkey(value) {
	if (typeof value !== "string") return "";
	const hex = value.trim().toLowerCase();
	return HEX64.test(hex) ? hex : "";
}

// Пустой результат — остров без администратора: канал не создаём и пункт меню
// остаётся честной заглушкой.
export function islandAdminPubkey() {
	return normalizePubkey(getRuntimeConfig().adminPubkey) || normalizePubkey(BUILD_ADMIN_PUBKEY);
}

// Один и тот же id на всех клиентах острова. Случайный UUID при каждом входе
// плодил бы новый канал.
export function problemsChannelId(adminPubkey) {
	const admin = normalizePubkey(adminPubkey);
	if (!admin) throw new Error("problemsChannelId: нужен pubkey администратора");
	const hex = bytesToHex(sha256(new TextEncoder().encode(`ugolok:problems-channel:v1:${admin}`)));
	const b = hex.slice(0, 32);
	const variant = (Number.parseInt(b.slice(16, 18), 16) & 0x3f) | 0x80;
	return `${b.slice(0, 8)}-${b.slice(8, 12)}-4${b.slice(13, 16)}-${variant.toString(16).padStart(2, "0")}${b.slice(18, 20)}-${b.slice(20, 32)}`;
}

// Куда ведёт пункт меню. Канал открываем, только если он уже лежит локально
// (свой у администратора, «Доступные» у остальных). Иначе — заглушка.
export function problemsOpenDecision(adminPubkey, hasLocalRow) {
	const admin = normalizePubkey(adminPubkey);
	if (admin && hasLocalRow) return { type: "channel", channelId: problemsChannelId(admin) };
	return { type: "stub" };
}

// Страницы kind 0. requestPage([filter]) → события. Останавливаемся, если
// страница короткая или реле вернуло ту же границу (until не сдвинулся).
export async function collectProfilePubkeys(requestPage, { pageSize = 500, maxPages = 4, isLive = () => true } = {}) {
	const pubs = new Set();
	let until;
	let prevOldest = Infinity;
	for (let page = 0; page < maxPages; page++) {
		if (!isLive()) break;
		const filter = { kinds: [0], limit: pageSize };
		if (until !== undefined) filter.until = until;
		const events = await requestPage([filter]);
		if (!Array.isArray(events) || events.length === 0) break;
		let oldest = Infinity;
		for (const event of events) {
			const pubkey = normalizePubkey(event?.pubkey);
			if (pubkey) pubs.add(pubkey);
			if (typeof event?.created_at === "number" && event.created_at < oldest) oldest = event.created_at;
		}
		if (events.length < pageSize) break;
		if (!Number.isFinite(oldest) || oldest >= prevOldest) break;
		prevOldest = oldest;
		until = oldest - 1;
	}
	return [...pubs];
}

async function loadOwnerChannel(ownerPubkey, dbKey, channelId) {
	const raw = await db.table("channels").get([ownerPubkey, channelId]);
	if (!raw) return null;
	const channelRow = fromEncryptedRow(raw, dbKey);
	if (channelRow.role !== "owner") return null;
	const meta = fromEncryptedRow(await db.table("channelKeyMeta").get([ownerPubkey, channelId]), dbKey);
	if (!meta) return null;
	const keyRow = fromEncryptedRow(await db.table("channelKeys").get([ownerPubkey, channelId, meta.currentVersion]), dbKey);
	if (!keyRow?.channelKey || !channelRow.channelTopic) return null;
	return {
		channelId,
		version: meta.currentVersion,
		channel: { channelId, channelTopic: channelRow.channelTopic, channelKey: keyRow.channelKey },
	};
}

// Уже выданным не шлём грант повторно (channelReaders). Сбой одного человека
// не останавливает остальных: следующий вход догонит пропуск.
// Повторный вход — догон тех, кто появился, пока администратора не было:
// их нет в channelReaders, VIEW уходит здесь. Пока вход не случился,
// подписать грант некому. Службу с ключом на сервере не делаем.
export async function grantProblemsChannelTo(ownerPubkey, ownerPrivKey, dbKey, readerPubkeys, publish) {
	const admin = normalizePubkey(ownerPubkey);
	if (!admin) return { granted: 0 };
	const channelId = problemsChannelId(admin);
	const loaded = await loadOwnerChannel(ownerPubkey, dbKey, channelId);
	if (!loaded) return { granted: 0 };
	let granted = 0;
	for (const candidate of readerPubkeys ?? []) {
		const reader = normalizePubkey(candidate);
		if (!reader || reader === admin) continue;
		const existing = await db.table("channelReaders").get([ownerPubkey, channelId, reader]);
		if (existing) continue;
		try {
			await sendViewGrant(ownerPubkey, ownerPrivKey, loaded.channel, reader, loaded.version, publish);
			await db.table("channelReaders").put({ ownerPubkey, channelId, readerPubkey: reader });
			granted += 1;
		} catch (err) {
			console.warn("problems channel: грант не ушёл", err?.message ?? err);
		}
	}
	return { granted, channelId };
}

// relayState(channelId) → "absent" | "present" | "deleted".
// present без локального ключа — ждём self-грант, новый канал не создаём
// (иначе второе устройство администратора затрёт ключ первого).
export async function ensureProblemsChannel({
	ownerPubkey,
	ownerPrivKey,
	dbKey,
	adminPubkey,
	publish,
	relayState,
	listReaderPubkeys,
}) {
	const admin = normalizePubkey(adminPubkey);
	if (!admin || normalizePubkey(ownerPubkey) !== admin) {
		return { created: false, granted: 0, reason: "not-admin" };
	}
	const channelId = problemsChannelId(admin);
	const existing = await db.table("channels").get([ownerPubkey, channelId]);
	if (!existing) {
		const state = await relayState(channelId);
		if (state === "deleted") return { created: false, granted: 0, reason: "deleted", channelId };
		if (state === "present") return { created: false, granted: 0, reason: "await-key", channelId };
		await createChannel(
			ownerPubkey,
			ownerPrivKey,
			dbKey,
			{ name: PROBLEMS_CHANNEL_NAME, description: "", rules: "" },
			[],
			publish,
			{ channelId },
		);
	}
	const readers = typeof listReaderPubkeys === "function" ? await listReaderPubkeys() : [];
	const { granted } = await grantProblemsChannelTo(ownerPubkey, ownerPrivKey, dbKey, readers, publish);
	return { created: !existing, granted, channelId, reason: "ok" };
}
