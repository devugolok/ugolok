// Отдел «звонки»: живая подписка на сигналинг звонка (kind 20075). Вынесено из transport.js
// без изменений (transport-decomposition.md, шаги 4–10); соединение — через ctx.
import { ctx } from "../ctx.js";
import { processedEventIds, isNewEvent } from "../event-gate.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { handleIncomingCallSignal } from "../../call.js";
import { CALL_SIGNAL_KIND } from "../../../../domain/calls/signaling-adapter.js";
import { noteObservedCreatedAt } from "../../../../domain/transport/relay-clock.js";
import { releaseEventCursor, unclaimEvent } from "../../event-claim.js";
import { eventFromPairedRelay, pairedMemberOpen, pairedRelayUrl } from "../../paired-relay.js";
import { subscriptions } from "../session-state.js";

const CALL_SUB_ID = "call-signal";

function callSlot() {
	return subscriptions.slots.callSignal ?? null;
}

function sendCallSub() {
	const slot = callSlot();
	if (!slot?.subscriber || !slot.pubkey) return;
	const url = pairedRelayUrl.value;
	const memberUp = !url || pairedMemberOpen();
	const key = (url || "*") + "|" + (memberUp ? "up" : "down");
	if (key === slot.armedKey) return;
	if (!memberUp) {
		slot.armedKey = key;
		return;
	}
	try {
		const filters = [{ "#p": [slot.pubkey], kinds: [CALL_SIGNAL_KIND] }];
		if (url) slot.subscriber.subscribe(CALL_SUB_ID, filters, { url });
		else slot.subscriber.subscribe(CALL_SUB_ID, filters);
		slot.armedKey = key;
	} catch {
		slot.armedKey = "";
	}
}

// Повтор, когда сокет острова открылся позже агрегата пула. Иначе REQ ушёл
// только на официальный релей и на острове не запомнился.
export function refreshCallSignalSubscription() {
	sendCallSub();
}

// Сигналинг звонка (kind 20075). #p:[я], не authors. Дедуп по event.id.
// Вызывается сразу после готовности publisher, не после загрузки истории.
export function startCallSignalSubscription(pubkeyHex, verifyBatch) {
	const subscriber = createSubscriber(ctx.connection, {
		verifyBatch,
		onBatch: (events, _subId, sources = []) => {
			for (let i = 0; i < events.length; i++) {
				const event = events[i];
				if (!isNewEvent(event.id)) continue;
				try {
					if (!eventFromPairedRelay(sources[i])) {
						releaseEventCursor(ctx.connection, CALL_SUB_ID, event.id);
						continue;
					}
					if (typeof event.created_at === "number") noteObservedCreatedAt(event.created_at);
					handleIncomingCallSignal(event);
					releaseEventCursor(ctx.connection, CALL_SUB_ID, event.id);
				} catch {
					unclaimEvent(processedEventIds, ctx.connection, CALL_SUB_ID, event);
				}
			}
		},
	});
	subscriptions.slots.callSignal = { subscriber, pubkey: pubkeyHex, armedKey: "" };
	ctx.connection.addMessageHandler(subscriber.handleMessage);
	sendCallSub();
}
