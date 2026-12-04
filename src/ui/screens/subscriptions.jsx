import { useState, useEffect } from "preact/hooks";
import { currentUser, privKeySig, dbKeySig } from "../signals/auth.js";
import { publish } from "../signals/transport.js";
import { messagingActivity, bumpMessagingActivity } from "../signals/chats.js";
import { listSubscribedChannels, unsubscribeFromChannelAction, countSubscribersForChannels } from "../../domain/content/channel.js";
import { openChannel, goTo, getSavedHome, setSessionHome } from "../signals/place.js";
import ChannelAvatarThumb from "../components/channel-avatar-thumb.jsx";
import FavStar, { pinnedIds } from "../components/fav-star.jsx";
import { sortPinnedFirst } from "../pinned-order.js";
import Screen from "../components/screen.jsx";
import { mobileSectionReel } from "../components/shell-nav.jsx";
import { t, errorMessage } from "../signals/i18n.js";
import { pushToast } from "../signals/toasts.js";

function Row({ channel, onOpen, onUnsubscribe, busy }) {
	return (
		<li class="channel-card-item row" style={{ "--gap": "var(--space-s)", "--align": "center", justifyContent: "space-between" }}>
			<button type="button" onClick={() => onOpen(channel.id)} class="channel-card-link row grow" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
				<ChannelAvatarThumb channel={channel} />
				<span class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<strong>{channel.name || t("channels.card.untitled")}</strong>
					{channel.description && <small class="channel-card__desc">{channel.description}</small>}
				</span>
			</button>
			<span class="row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
				<FavStar kind="channel" id={channel.id} name={channel.name || t("channels.card.untitled")} />
				<button type="button" class="btn btn--secondary" disabled={busy} onClick={() => onUnsubscribe(channel.id)}>
					{t("channels.card.unsubscribeButton")}
				</button>
			</span>
		</li>
	);
}

export default function Subscriptions() {
	const ownerPubkey = currentUser.value.id;
	const privKey = privKeySig.value;
	const dbKey = dbKeySig.value;
	const [subscribed, setSubscribed] = useState([]);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [ready, setReady] = useState(false);

	async function refresh() {
		const list = await listSubscribedChannels(ownerPubkey, dbKey);
		// Пустой раздел не оставляем на экране: оболочка такой пункт прячет,
		// а домашние подписки без единой подписки снова становятся чатами.
		if (list.length === 0) {
			if (getSavedHome() === "subscriptions") setSessionHome("chat");
			goTo({ kind: "chat" });
			return;
		}
		if (getSavedHome() === "subscriptions") setSessionHome("subscriptions");
		setSubscribed([...list].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)));
		setReady(true);
		await countSubscribersForChannels(ownerPubkey, dbKey, list.map((c) => c.id));
	}

	useEffect(() => {
		refresh().catch((e) => setError(errorMessage(e)));
	}, [ownerPubkey, messagingActivity.value]);

	async function handleUnsubscribe(channelId) {
		setBusy(true);
		setError("");
		try {
			await unsubscribeFromChannelAction(ownerPubkey, privKey, channelId, publish);
			pushToast({ title: t("channels.list.unsubscribedToast") });
			bumpMessagingActivity();
			await refresh();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Screen title={t("shell.subscriptionsGroupHeading")} slices={mobileSectionReel()}>
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			{!ready ? (
				<p class="t-hint">{t("common.loading")}</p>
			) : subscribed.length === 0 ? (
				<p class="t-hint">{t("channels.list.subscriptionsEmpty")}</p>
			) : (
				<ul role="list" class="channel-list stack" style={{ "--gap": "var(--space-2xs)" }}>
					{sortPinnedFirst(subscribed, pinnedIds("channel"), (channel) => channel.id, (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).map((channel) => (
						<Row key={channel.id} channel={channel} onOpen={openChannel} onUnsubscribe={handleUnsubscribe} busy={busy} />
					))}
				</ul>
			)}
		</Screen>
	);
}
