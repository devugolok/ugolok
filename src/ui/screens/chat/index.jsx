import { useState, useEffect } from "preact/hooks";
import { currentUser, privKeySig, dbKeySig } from "../../signals/auth.js";
import { notifyConnectionTrouble } from "../../signals/connection-notice.js";
import { ensureConnected, refreshLiveProfileSubscription } from "../../signals/transport.js";
import { place, openChat } from "../../signals/place.js";
import { desktopShell } from "../../signals/shell-layout.js";
import ChatList from "./chat-list.jsx";
import ChatWindow from "./chat-window.jsx";
import ComposeMessage from "./compose-message.jsx";
import { t } from "../../signals/i18n.js";

export default function Chat() {
	const ownerPubkey = currentUser.value.id;
	const privKey = privKeySig.value;
	const dbKey = dbKeySig.value;
	const split = desktopShell.value;

	const [composing, setComposing] = useState(false);

	useEffect(() => {
		ensureConnected(ownerPubkey, privKey, dbKey)
			.then(() => refreshLiveProfileSubscription(ownerPubkey))
			.catch(() => notifyConnectionTrouble());
	}, [ownerPubkey]);

	const compose = (
		<ComposeMessage
			ownerPubkey={ownerPubkey}
			privKey={privKey}
			dbKey={dbKey}
			onCancel={() => setComposing(false)}
			onSent={(recipient) => {
				setComposing(false);
				openChat(recipient);
			}}
		/>
	);
	const list = <ChatList ownerPubkey={ownerPubkey} privKey={privKey} dbKey={dbKey} onCompose={() => setComposing(true)} />;
	const windowPane =
		place.value.kind === "chat" && place.value.id ? (
			<ChatWindow key={place.value.id} ownerPubkey={ownerPubkey} privKey={privKey} dbKey={dbKey} contactPubkey={place.value.id} />
		) : null;

	if (split) {
		return (
			<div class="split-pane">
				<div class="split-pane__list">{list}</div>
				<div class="split-pane__main">
					{composing ? compose : windowPane ? windowPane : <p class="split-pane__empty t-hint">{t("shell.splitEmptyChat")}</p>}
				</div>
			</div>
		);
	}

	if (windowPane) return windowPane;
	if (composing) return compose;
	return list;
}
