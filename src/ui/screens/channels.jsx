import { useState, useEffect, useId, useMemo } from "preact/hooks";
import { currentUser, privKeySig, dbKeySig } from "../signals/auth.js";
import { ensureConnected, publish, refreshChannelContentSubscription } from "../signals/transport.js";
import { groups, refreshGroups } from "../signals/contacts.js";
import { messagingActivity, bumpMessagingActivity } from "../signals/chats.js";
import {
	createChannel,
	listOwnedChannels,
	listSubscribedChannels,
	listAvailableChannels,
	subscribeToChannelAction,
	unsubscribeFromChannelAction,
	countSubscribersForChannels,
} from "../../domain/content/channel.js";
import { validateAttachment } from "../../domain/files/attachment-validation.js";
import { uploadMessageAttachment } from "../../domain/messaging/attachments.js";
import { place, openChannel } from "../signals/place.js";
import { desktopShell } from "../signals/shell-layout.js";
import { mobileSectionReel } from "../components/shell-nav.jsx";
import ChannelDetail from "./channel.jsx";
import ChannelAvatarThumb from "../components/channel-avatar-thumb.jsx";
import FavStar, { pinnedIds } from "../components/fav-star.jsx";
import { sortPinnedFirst } from "../pinned-order.js";
import Screen from "../components/screen.jsx";
import IconPlus from "../icons/plus.jsx";
import IconHash from "../icons/hash.jsx";
import IconReader from "../icons/reader.jsx";
import IconScroll from "../icons/scroll.jsx";
import IconCamera from "../icons/camera.jsx";
import { t, tPlural, currentLocale, errorMessage } from "../signals/i18n.js";
import { formatInLocalZone } from "../format-clock.js";
import { pushToast } from "../signals/toasts.js";
import { notifyConnectionTrouble } from "../signals/connection-notice.js";
import { uploadTarget } from "../../domain/files/servers.js";

const NAME_MAX_LENGTH = 100; // ТЗ пользователя
const DESCRIPTION_MAX_LENGTH = 500;
const RULES_MAX_LENGTH = 1000;

function formatUpdatedDate(unixSeconds) {
	if (typeof unixSeconds !== "number" || !Number.isFinite(unixSeconds)) return null;
	return formatInLocalZone(unixSeconds * 1000, currentLocale.value, { day: "2-digit", month: "long", year: "numeric" });
}

export function channelCardMeta(subscriberCount, updated) {
	const parts = [];
	if (typeof subscriberCount === "number") parts.push(tPlural("channel.subscribersCount", subscriberCount));
	if (updated) parts.push(t("channels.card.updated", { date: updated }));
	return parts.join(" · ");
}

function ChannelCard({ channel, subscriberCount, showSubscribe, onSubscribe, showUnsubscribe, onUnsubscribe, onOpen, busy }) {
	const meta = channelCardMeta(subscriberCount, formatUpdatedDate(channel.updatedAt));
	return (
		<li class="channel-card-item row" style={{ "--gap": "var(--space-s)", "--align": "center", justifyContent: "space-between" }}>
			<button type="button" onClick={() => onOpen(channel.id)} class="channel-card-link row grow" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
				<ChannelAvatarThumb channel={channel} />
				<span class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<strong>{channel.name || t("channels.card.untitled")}</strong>
					{channel.description && <small class="channel-card__desc">{channel.description}</small>}
					{meta && <small class="t-hint">{meta}</small>}
				</span>
			</button>
			{showSubscribe ? (
				<button class="btn btn--secondary" type="button" disabled={busy} onClick={() => onSubscribe(channel.id)}>
					{t("channels.card.subscribeButton")}
				</button>
			) : showUnsubscribe ? (
				<span class="row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
					<FavStar kind="channel" id={channel.id} name={channel.name || t("channels.card.untitled")} />
					<button type="button" class="btn btn--secondary" disabled={busy} onClick={() => onUnsubscribe(channel.id)}>
						{t("channels.card.unsubscribeButton")}
					</button>
				</span>
			) : (
				<FavStar kind="channel" id={channel.id} name={channel.name || t("channels.card.untitled")} />
			)}
		</li>
	);
}

function ChannelList({ channels, subscriberCounts, emptyText, showSubscribe, onSubscribe, showUnsubscribe, onUnsubscribe, onOpen, busy }) {
	if (channels.length === 0) {
		return <p style={{ color: "var(--muted)" }}>{emptyText}</p>;
	}
	return (
		<ul role="list" class="channel-list stack" style={{ "--gap": "var(--space-2xs)" }}>
			{channels.map((channel) => (
				<ChannelCard key={channel.id} channel={channel} subscriberCount={subscriberCounts?.[channel.id]} showSubscribe={showSubscribe} onSubscribe={onSubscribe} showUnsubscribe={showUnsubscribe} onUnsubscribe={onUnsubscribe} onOpen={onOpen} busy={busy} />
			))}
		</ul>
	);
}

function CreateChannelForm({ ownerPubkey, privKey, dbKey, onCreated, onCancel }) {
	const instanceId = useId();
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [rules, setRules] = useState("");
	const [avatarFile, setAvatarFile] = useState(null);
	const [avatarError, setAvatarError] = useState("");
	const avatarPreviewUrl = useMemo(() => (avatarFile ? URL.createObjectURL(avatarFile) : ""), [avatarFile]);
	useEffect(() => () => avatarPreviewUrl && URL.revokeObjectURL(avatarPreviewUrl), [avatarPreviewUrl]);
	const [allowChatAttachments, setAllowChatAttachments] = useState(true);
	const [selectedGroupIds, setSelectedGroupIds] = useState(() => new Set());
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		refreshGroups(ownerPubkey, dbKey).catch(() => {});
	}, [ownerPubkey]);

	function handleAvatarSelected(e) {
		const file = e.currentTarget.files?.[0];
		e.currentTarget.value = "";
		if (!file) return;
		setAvatarFile(file);
		try {
			validateAttachment({ mime: file.type, size: file.size });
			setAvatarError("");
		} catch (err) {
			setAvatarError(errorMessage(err));
		}
	}

	function toggleGroup(groupId) {
		setSelectedGroupIds((prev) => {
			const next = new Set(prev);
			if (next.has(groupId)) next.delete(groupId);
			else next.add(groupId);
			return next;
		});
	}

	async function handleSubmit(e) {
		e.preventDefault();
		if (busy || name.length === 0) return;
		if (avatarFile && avatarError) return;
		setBusy(true);
		setError("");
		try {
			let avatarDescriptor;
			if (avatarFile) {
				const bytes = new Uint8Array(await avatarFile.arrayBuffer());
				avatarDescriptor = await uploadMessageAttachment(uploadTarget(), bytes, { mime: avatarFile.type, name: avatarFile.name }, privKey, { journal: { purpose: "avatar", target: "channel" } });
			}
			await createChannel(
				ownerPubkey,
				privKey,
				dbKey,
				{ name, description, rules, avatarDescriptor, allowChatAttachments },
				[...selectedGroupIds],
				publish,
			);
			await refreshChannelContentSubscription(ownerPubkey, dbKey);
			onCreated();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<form class="channel-form stack box" onSubmit={handleSubmit} style={{ "--gap": "var(--space-s)", "--pad": "var(--space-m)" }}>
			<h2>{t("channels.create.title")}</h2>
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}

			<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
				<label for={`${instanceId}-name`}>{t("channels.create.nameLabel")}</label>
				<div class="field-icon">
					<IconHash class="icon field-icon__ico" aria-hidden="true" />
					<input class="field-icon__input"
						id={`${instanceId}-name`}
						type="text"
						value={name}
						maxLength={NAME_MAX_LENGTH}
						onInput={(e) => setName(e.currentTarget.value)}
						required
					/>
				</div>
			</div>

			<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
				<label for={`${instanceId}-description`}>{t("channels.create.descriptionLabel")}</label>
				<div class="field-icon field-icon--area field-icon--tall">
					<IconReader class="icon field-icon__ico" aria-hidden="true" />
					<textarea class="field-icon__input"
						id={`${instanceId}-description`}
						value={description}
						maxLength={DESCRIPTION_MAX_LENGTH}
						onInput={(e) => setDescription(e.currentTarget.value)}
						rows={6}
					/>
				</div>
			</div>

			<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
				<label for={`${instanceId}-rules`}>{t("channels.create.rulesLabel")}</label>
				<div class="field-icon field-icon--area">
					<IconScroll class="icon field-icon__ico" aria-hidden="true" />
					<textarea class="field-icon__input"
						id={`${instanceId}-rules`}
						value={rules}
						maxLength={RULES_MAX_LENGTH}
						onInput={(e) => setRules(e.currentTarget.value)}
						rows={4}
					/>
				</div>
			</div>

			<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
				<label class="avatar-pick" for={`${instanceId}-avatar`}>
					<span class="avatar-pick__circle">
						{avatarPreviewUrl && !avatarError ? <img src={avatarPreviewUrl} alt="" /> : <IconCamera class="icon" aria-hidden="true" />}
					</span>
					<span class="avatar-pick__text" style={avatarError ? { color: "var(--bad)" } : undefined}>
						{avatarError || (avatarFile ? avatarFile.name : t("channels.create.avatarLabel"))}
					</span>
				</label>
				<input id={`${instanceId}-avatar`} class="visually-hidden" type="file" accept="image/*" onChange={handleAvatarSelected} />
			</div>

			<div class="row" style={{ "--gap": "var(--space-3xs)", "--align": "center" }}>
				<input
					id={`${instanceId}-allow-chat-attachments`}
					type="checkbox"
					checked={allowChatAttachments}
					onChange={(e) => setAllowChatAttachments(e.currentTarget.checked)}
				/>
				<label for={`${instanceId}-allow-chat-attachments`}>{t("channels.create.allowChatAttachmentsLabel")}</label>
			</div>

			{/* Не в панели/боксе — своей рамки+радиуса+отступа не заглушаем
			    (fieldset в minimal.css уже token-based), тот же вид, что у
			    unlock.jsx/permission-editor.jsx. Найдено живой проверкой:
			    обнулённый border/padding без внешней рамки-опоры выглядит
			    голым. */}
			<fieldset class="stack" style={{ "--gap": "var(--space-3xs)" }}>
				<legend>{t("channels.create.visibilityLegend")}</legend>
				<p style={{ color: "var(--muted)" }}>
					{t("channels.create.visibilityHint")}
				</p>
				{groups.value.length === 0 ? (
					<p style={{ color: "var(--muted)" }}>{t("channels.create.noGroups")}</p>
				) : (
					<ul role="list" style={{ listStyle: "none", paddingInlineStart: 0 }}>
						{groups.value.map((g) => (
							<li key={g.id}>
								<span class="row" style={{ "--gap": "var(--space-3xs)", "--align": "center" }}>
									<input
										id={`${instanceId}-group-${g.id}`}
										type="checkbox"
										checked={selectedGroupIds.has(g.id)}
										onChange={() => toggleGroup(g.id)}
									/>
									<label for={`${instanceId}-group-${g.id}`}>
										{t("channels.create.groupWithCount", { name: g.name, count: g.memberPubkeys.length })}
									</label>
								</span>
							</li>
						))}
					</ul>
				)}
			</fieldset>

			<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
				<button class="btn btn--primary" type="submit" disabled={busy || name.length === 0}>
					{busy ? t("channels.create.submitting") : t("common.create")}
				</button>
				<button type="button" class="btn btn--secondary" onClick={onCancel} disabled={busy}>
					{t("common.cancel")}
				</button>
			</div>
		</form>
	);
}

function ChannelsList() {
	const ownerPubkey = currentUser.value.id;
	const privKey = privKeySig.value;
	const dbKey = dbKeySig.value;

	const [owned, setOwned] = useState([]);
	const [subscribed, setSubscribed] = useState([]);
	const [available, setAvailable] = useState([]);
	const [subscriberCounts, setSubscriberCounts] = useState({});
	const [showCreateForm, setShowCreateForm] = useState(false);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		ensureConnected(ownerPubkey, privKey, dbKey).catch(() => notifyConnectionTrouble());
	}, [ownerPubkey]);

	async function refreshLists() {
		const o = await listOwnedChannels(ownerPubkey, dbKey);
		const s = await listSubscribedChannels(ownerPubkey, dbKey);
		const a = await listAvailableChannels(ownerPubkey, dbKey);
		setOwned(o);
		setSubscribed(s);
		setAvailable(a);
		setSubscriberCounts(await countSubscribersForChannels(ownerPubkey, dbKey, [...o, ...s, ...a].map((c) => c.id)));
	}

	// messagingActivity — тот же диспетчерский сигнал, что чат/контакты (этап 27,
	// находка 2): transport.js бампает его на новый VIEW-грант/метаданные/allowlist.
	useEffect(() => {
		refreshLists().catch((e) => setError(errorMessage(e)));
	}, [ownerPubkey, messagingActivity.value]);

	async function handleSubscribe(channelId) {
		setBusy(true);
		setError("");
		try {
			await subscribeToChannelAction(ownerPubkey, privKey, channelId, publish);
			pushToast({ title: t("channels.list.subscribedToast") });
			bumpMessagingActivity();
			await refreshLists();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	async function handleUnsubscribe(channelId) {
		setBusy(true);
		setError("");
		try {
			await unsubscribeFromChannelAction(ownerPubkey, privKey, channelId, publish);
			pushToast({ title: t("channels.list.unsubscribedToast") });
			bumpMessagingActivity();
			await refreshLists();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Screen
			title={t("nav.channels")}
			slices={mobileSectionReel()}
			actions={
				!showCreateForm && (
					<button class="btn btn--primary screen-cta" type="button" onClick={() => setShowCreateForm(true)}>
						<IconPlus /> {t("channels.createChannelButton")}
					</button>
				)
			}
		>
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}

			{showCreateForm && (
				<CreateChannelForm
					ownerPubkey={ownerPubkey}
					privKey={privKey}
					dbKey={dbKey}
					onCreated={() => {
						setShowCreateForm(false);
						refreshLists();
					}}
					onCancel={() => setShowCreateForm(false)}
				/>
			)}

			{/* «Мои каналы» и «Подписки» — блоки в ленте, не вкладки.
			    «Доступные» — сбоку. Подписанный канал открывается здесь,
			    не только через контакты. */}
			<div class="channels-layout">
				<div class="channels-main stack" style={{ "--gap": "var(--space-l)" }}>
					<section class="channels-block">
						<h2>{t("channels.list.myChannelsTitle", { count: owned.length })}</h2>
						<ChannelList channels={sortPinnedFirst(owned, pinnedIds("channel"), (channel) => channel.id, (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))} subscriberCounts={subscriberCounts} emptyText={t("channels.list.myChannelsEmpty")} onOpen={openChannel} />
					</section>
					<section class="channels-block">
						<h2>{t("channels.list.subscriptionsTitle", { count: subscribed.length })}</h2>
						<ChannelList
							channels={sortPinnedFirst(subscribed, pinnedIds("channel"), (channel) => channel.id, (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))}
							subscriberCounts={subscriberCounts}
							emptyText={t("channels.list.subscriptionsEmpty")}
							showUnsubscribe
							onUnsubscribe={handleUnsubscribe}
							onOpen={openChannel}
							busy={busy}
						/>
					</section>
				</div>
				<aside class="channels-aside" aria-label={t("channels.list.availableAriaLabel")}>
					<h2>{t("channels.list.availableTitle", { count: available.length })}</h2>
					<ChannelList
						channels={sortPinnedFirst(available, pinnedIds("channel"), (channel) => channel.id, (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))}
						subscriberCounts={subscriberCounts}
						emptyText={t("channels.list.availableEmpty")}
						showSubscribe
						onSubscribe={handleSubscribe}
						onOpen={openChannel}
						busy={busy}
					/>
				</aside>
			</div>
		</Screen>
	);
}

export default function Channels() {
	const split = desktopShell.value;
	const detail =
		place.value.kind === "channel" && place.value.id ? (
			<ChannelDetail ownerPubkey={currentUser.value.id} privKey={privKeySig.value} dbKey={dbKeySig.value} channelId={place.value.id} />
		) : null;
	if (split) {
		return (
			<div class="split-pane">
				<div class="split-pane__list">
					<ChannelsList />
				</div>
				<div class="split-pane__main">{detail || <p class="split-pane__empty t-hint">{t("shell.splitEmptyChannel")}</p>}</div>
			</div>
		);
	}
	if (detail) return detail;
	return <ChannelsList />;
}
