// Отдел «звонки»: живая подписка на сигналинг звонка (kind 20075). Вынесено из transport.js
// без изменений (transport-decomposition.md, шаги 4–10); соединение — через ctx.
import { ctx } from "../ctx.js";
import { processedEventIds, isNewEvent } from "../event-gate.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { handleIncomingCallSignal } from "../../call.js";
import { CALL_SIGNAL_KIND } from "../../../../domain/calls/signaling-adapter.js";
import { releaseEventCursor, unclaimEvent } from "../../event-claim.js";

// Сигналинг звонка (kind 20075). #p:[я], не authors. Дедуп по event.id.
// Вызывается сразу после готовности publisher, не после загрузки истории.
export function startCallSignalSubscription(pubkeyHex, verifyBatch) {
	const callSignalSubscriber = createSubscriber(ctx.connection, {
		verifyBatch,
		onBatch: (events) => {
			for (const event of events) {
				if (!isNewEvent(event.id)) continue;
				try {
					handleIncomingCallSignal(event);
					releaseEventCursor(ctx.connection, "call-signal", event.id);
				} catch {
					unclaimEvent(processedEventIds, ctx.connection, "call-signal", event);
				}
			}
		},
	});
	ctx.connection.addMessageHandler(callSignalSubscriber.handleMessage);
	callSignalSubscriber.subscribe("call-signal", [{ "#p": [pubkeyHex], kinds: [CALL_SIGNAL_KIND] }]);
}
