// Присутствие сессии (kind 20078): публикуем, пока нужный релей открыт,
// и читаем чужие события в тот же lastSeen. Отдел не импортирует outbox:
// publish приходит аргументом, соединение — через ctx.
import { ctx } from "../ctx.js";
import { processedEventIds, isNewEvent } from "../event-gate.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { releaseEventCursor, unclaimEvent } from "../../event-claim.js";
import { notePeerActivity } from "../../../../domain/messaging/peer-presence.js";
import { buildSessionPresenceEvent, SESSION_PRESENCE_KIND, SESSION_PRESENCE_INTERVAL_MS } from "../../../../domain/messaging/session-presence.js";
import { noteObservedCreatedAt, noteRelayReject } from "../../../../domain/transport/relay-clock.js";
import { connState } from "../session-state.js";
import { eventFromPairedRelay, pairedMemberOpen, pairedRelayUrl } from "../../paired-relay.js";

const PRESENCE_SUB_ID = "session-presence";
const PRESENCE_SINCE_SEC = 120;

function instanceRelayOpen() {
	const url = pairedRelayUrl.value;
	if (!url) {
		const state = connState.value;
		return state === "connected" || state === "subscribed";
	}
	return pairedMemberOpen();
}

let refreshPresence = () => {};

export function refreshSessionPresence() {
	refreshPresence();
}

function authorList(getAuthors, pubkeyHex) {
	const raw = typeof getAuthors === "function" ? getAuthors() : [];
	const mine = String(pubkeyHex || "").toLowerCase();
	const seen = new Set();
	const authors = [];
	for (const item of raw ?? []) {
		if (typeof item !== "string" || !/^[0-9a-f]{64}$/i.test(item)) continue;
		const hex = item.toLowerCase();
		if (hex === mine || seen.has(hex)) continue;
		seen.add(hex);
		authors.push(hex);
	}
	authors.sort();
	return authors;
}

export function startSessionPresence({ pubkeyHex, privKey, publish, verifyBatch, getAuthors }) {
	let stopped = false;
	let authorKey = "";
	let subscribed = false;
	const subscriber = createSubscriber(ctx.connection, {
		verifyBatch,
		onBatch: async (events, _subId, sources = []) => {
			for (let i = 0; i < events.length; i++) {
				const event = events[i];
				if (event?.kind !== SESSION_PRESENCE_KIND) continue;
				if (!isNewEvent(event.id)) continue;
				try {
					const pubkey = typeof event.pubkey === "string" ? event.pubkey.toLowerCase() : "";
					// Чужой last seen — только если событие пришло с релея инстанса.
					// Официальный релей не доказывает, что сессия на острове.
					if (pubkey && pubkey !== String(pubkeyHex).toLowerCase() && eventFromPairedRelay(sources[i])) {
						noteObservedCreatedAt(event.created_at);
						await notePeerActivity(pubkeyHex, event.pubkey, event.created_at, undefined, { session: true });
					}
					releaseEventCursor(ctx.connection, PRESENCE_SUB_ID, event.id);
				} catch {
					unclaimEvent(processedEventIds, ctx.connection, PRESENCE_SUB_ID, event);
				}
			}
		},
	});
	ctx.connection.addMessageHandler(subscriber.handleMessage);

	function ensureSub() {
		const authors = authorList(getAuthors, pubkeyHex);
		const url = pairedRelayUrl.value;
		const memberUp = !url || pairedMemberOpen();
		// Ключ включает фазу острова: REQ, ушедший до открытия сокета, на члене
		// не запоминается и сам не повторится (relay-pool send бросает раньше activeReqs).
		const key = authors.join(",") + "|" + (url || "") + "|" + (memberUp ? "up" : "down");
		if (key === authorKey) return;
		if (authors.length === 0) {
			authorKey = key;
			if (!subscribed) return;
			subscribed = false;
			try {
				subscriber.unsubscribe(PRESENCE_SUB_ID);
			} catch {
				// сокет уже закрыт — подписка всё равно умрёт вместе с пулом
			}
			return;
		}
		if (!memberUp) {
			authorKey = key;
			return;
		}
		const since = Math.floor(Date.now() / 1000) - PRESENCE_SINCE_SEC;
		try {
			const filters = [{ authors, kinds: [SESSION_PRESENCE_KIND], since }];
			if (url) subscriber.subscribe(PRESENCE_SUB_ID, filters, { url });
			else subscriber.subscribe(PRESENCE_SUB_ID, filters);
			authorKey = key;
			subscribed = true;
		} catch {
			authorKey = "";
		}
	}

	async function publishPresence() {
		for (let attempt = 0; attempt < 4; attempt++) {
			const event = buildSessionPresenceEvent(privKey);
			const result = await publish(event);
			if (result?.ok !== false) return;
			const kind = noteRelayReject(result?.reason);
			if (kind !== "clock-behind" && kind !== "clock-ahead") return;
		}
	}

	async function tick() {
		if (stopped) return;
		ensureSub();
		if (!instanceRelayOpen()) return;
		try {
			await publishPresence();
		} catch {
			// следующий тик: остров мог ещё подниматься
		}
	}

	const refresh = () => {
		if (!stopped) ensureSub();
	};
	refreshPresence = refresh;

	void tick();
	const timer = setInterval(() => {
		void tick();
	}, SESSION_PRESENCE_INTERVAL_MS);
	if (typeof timer.unref === "function") timer.unref();

	return () => {
		stopped = true;
		if (refreshPresence === refresh) refreshPresence = () => {};
		clearInterval(timer);
		if (!subscribed) return;
		subscribed = false;
		try {
			subscriber.unsubscribe(PRESENCE_SUB_ID);
		} catch {
			// teardown уже закрыл сокет
		}
	};
}
