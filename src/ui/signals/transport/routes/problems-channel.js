// NAY-109. После входа администратора острова: создать канал, если его ещё нет,
// и разослать VIEW тем, у кого на реле есть профиль (kind 0). Чужой вход
// сюда не заходит. Сбой не роняет сценарий входа — вызывающий ловит ошибку.
import { ctx } from "../ctx.js";
import { connectSession } from "../session-state.js";
import { oneShotRequest } from "../../../../core/transport/deadline.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { bumpMessagingActivity } from "../../chats.js";
import {
	islandAdminPubkey,
	normalizePubkey,
	ensureProblemsChannel,
	grantProblemsChannelTo,
	collectProfilePubkeys,
} from "../../../../domain/content/problems-channel.js";

function request(filters) {
	return oneShotRequest(ctx.connection, filters, { timeoutMs: 8000, verifyBatch: ctx.verifyBatch });
}

function startLiveGrants(ownerPubkey, privKey, dbKey, publish, sinceSec) {
	if (!ctx.connection) return;
	if (!ctx.subs.problemsProfiles) {
		ctx.subs.problemsProfiles = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: (events) => {
				const pubs = [];
				for (const event of events) {
					const pubkey = normalizePubkey(event?.pubkey);
					if (pubkey) pubs.push(pubkey);
				}
				if (pubs.length === 0) return;
				grantProblemsChannelTo(ownerPubkey, privKey, dbKey, pubs, publish)
					.then((result) => {
						if (result.granted > 0) bumpMessagingActivity();
					})
					.catch((err) => {
						console.warn("problems channel: живой грант не ушёл", err?.message ?? err);
					});
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.problemsProfiles.handleMessage);
	}
	// since снят ДО исторического обхода. Профиль, опубликованный пока шли
	// страницы, не проваливается в дыру между REQ и живой подпиской.
	// Повтор того же pubkey безвреден: channelReaders его пропустит.
	ctx.subs.problemsProfiles.subscribe("problems-profiles", [{ kinds: [0], since: sinceSec }]);
}

export async function maintainProblemsChannel(ownerPubkey, privKey, dbKey, epoch, publish) {
	const admin = islandAdminPubkey();
	if (!admin || normalizePubkey(ownerPubkey) !== admin) return;
	if (!ctx.connection || !connectSession.isLive(epoch)) return;

	// Секунда запаса: часы клиента и реле могут разъехаться на границе since.
	const sinceSec = Math.floor(Date.now() / 1000) - 1;
	const isLive = () => connectSession.isLive(epoch);
	const result = await ensureProblemsChannel({
		ownerPubkey,
		ownerPrivKey: privKey,
		dbKey,
		adminPubkey: admin,
		publish,
		relayState: async (channelId) => {
			const [metas, deletions] = await Promise.all([
				request([{ authors: [admin], kinds: [30060], "#d": [channelId], limit: 1 }]),
				request([{ authors: [admin], kinds: [5], "#a": [`30060:${admin}:${channelId}`], limit: 1 }]),
			]);
			if (Array.isArray(deletions) && deletions.length > 0) return "deleted";
			if (Array.isArray(metas) && metas.length > 0) return "present";
			return "absent";
		},
		listReaderPubkeys: () => collectProfilePubkeys((filters) => request(filters), { isLive }),
	});
	if (!isLive()) return;
	if (result.reason === "ok") {
		if (result.created || result.granted > 0) bumpMessagingActivity();
		startLiveGrants(ownerPubkey, privKey, dbKey, publish, sinceSec);
	}
}
