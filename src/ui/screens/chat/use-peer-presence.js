// «Был в сети» и курсоры доставки/прочтения собеседника; подтверждение прочтения,
// пока вкладка видна. Вынесено из chat-window.jsx (2026-10-22), поведение прежнее.
import { useState, useEffect } from "preact/hooks";
import { publishToContact } from "../../signals/transport.js";
import { messagingActivity } from "../../signals/chats.js";
import { getPeerLastSeenAt } from "../../../domain/messaging/peer-presence.js";
import { getPeerCursor, flushCursorNow } from "../../../domain/messaging/peer-cursors.js";
import { armPeerCursorAck } from "../../../domain/messaging/chat.js";

export function usePeerPresence({ ownerPubkey, privKey, dbKey, contactPubkey }) {
	const publishToChatPartner = (event) => publishToContact(event, contactPubkey);
	const [lastSeenAt, setLastSeenAt] = useState(null);
	const [peerCursor, setPeerCursor] = useState({ deliveredUpTo: 0, readUpTo: 0 });
	useEffect(() => {
		let cancelled = false;
		getPeerLastSeenAt(ownerPubkey, contactPubkey).then((v) => {
			if (!cancelled) setLastSeenAt(v);
		});
		getPeerCursor(ownerPubkey, contactPubkey).then((row) => {
			if (!cancelled) setPeerCursor(row);
		});
		return () => {
			cancelled = true;
		};
	}, [ownerPubkey, contactPubkey, messagingActivity.value]);
	useEffect(() => {
		function onVis() {
			if (document.visibilityState !== "visible") return;
			armPeerCursorAck(ownerPubkey, privKey, dbKey, contactPubkey, publishToChatPartner);
		}
		document.addEventListener("visibilitychange", onVis);
		if (document.visibilityState === "visible") onVis();
		return () => {
			document.removeEventListener("visibilitychange", onVis);
			flushCursorNow(ownerPubkey, contactPubkey);
		};
	}, [ownerPubkey, privKey, dbKey, contactPubkey]);

	return { lastSeenAt, peerCursor };
}
