import { useEffect } from "preact/hooks";
import { t, tPlural } from "../signals/i18n.js";
import { openChannelPost } from "../signals/place.js";
import { groupByDay } from "../group-by-day.js";
import ChannelAvatarThumb from "./channel-avatar-thumb.jsx";
import { PostComposer } from "./channel-shared.jsx";
import FeedItem from "./feed-item.jsx";
import IconPencil from "../icons/pencil.jsx";
import IconCross from "../icons/cross.jsx";
import IconShield from "../icons/shield.jsx";
import IconGear from "../icons/gear.jsx";
import { formatDateTime } from "./post-card.jsx";

function kickerLabel(role) {
	if (role === "owner") return t("channel.kicker.owner");
	if (role === "subscriber") return t("channel.kicker.subscriber");
	return t("channel.kicker.available");
}

// CHANNEL-V2 часть B4 — ChannelHead (единый блок в прокручиваемой ленте:
// аватар/кикер/описание/всплывашка правил) заменён тремя частями, которые
// channel.jsx раскладывает по слотам Screen — шапка больше не уезжает при
// прокрутке, не съедает первый экран на телефоне.
export function ChannelLead({ channelRow }) {
	return <ChannelAvatarThumb channel={channelRow} size="l" />;
}

export function ChannelSubtitle({ channelRow, subscriberCount }) {
	return (
		<div class="row ch-sub" style={{ "--gap": "var(--space-2xs)", "--align": "baseline" }}>
			<p class="t-hint truncate grow" style={{ "--lines": "1" }}>
				{kickerLabel(channelRow.role)}
				{typeof subscriberCount === "number" ? ` · ${tPlural("channel.subscribersCount", subscriberCount)}` : ""}
				{channelRow.updatedAt ? ` · ${t("channel.updatedLabel", { date: formatDateTime(channelRow.updatedAt) })}` : ""}
			</p>
		</div>
	);
}

export function ChannelDetails({ channelRow, subscriberCount, isOwner, isSubscriber, subscribeBusy, onClose, onModeration, onSettings, onUnsubscribe }) {
	const name = channelRow.name || t("channels.card.untitled");
	useEffect(() => {
		function onKey(e) {
			if (e.key === "Escape") onClose();
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);
	return (
		<div class="modal-backdrop" role="dialog" aria-modal="true" aria-label={t("channel.detailsAria", { name })} onClick={onClose}>
			<div class="modal-card channel-details" onClick={(e) => e.stopPropagation()}>
				<button type="button" class="icon-btn channel-details__close" aria-label={t("common.close")} onClick={onClose}>
					<IconCross />
				</button>
				<div class="channel-details__avatar">
					<ChannelAvatarThumb channel={channelRow} />
				</div>
				<h2 class="channel-details__name">{name}</h2>
				<p class="t-hint">
					{kickerLabel(channelRow.role)}
					{typeof subscriberCount === "number" ? ` · ${tPlural("channel.subscribersCount", subscriberCount)}` : ""}
					{channelRow.updatedAt ? ` · ${t("channel.updatedLabel", { date: formatDateTime(channelRow.updatedAt) })}` : ""}
				</p>
				{channelRow.description && (
					<>
						<p class="channel-details__label">{t("channels.create.descriptionLabel")}</p>
						<p class="channel-details__text">{channelRow.description}</p>
					</>
				)}
				{channelRow.rules && (
					<>
						<p class="channel-details__label">{t("channels.create.rulesLabel")}</p>
						<p class="channel-details__text">{channelRow.rules}</p>
					</>
				)}
				{(isOwner || isSubscriber) && (
					<div class="modal-card__actions">
						{isOwner && (
							<button type="button" class="btn btn--secondary" onClick={onModeration}>
								<IconShield /> {t("channel.tabs.moderation")}
							</button>
						)}
						{isOwner && (
							<button type="button" class="btn btn--secondary" onClick={onSettings}>
								<IconGear /> {t("channel.tabs.settings")}
							</button>
						)}
						{isSubscriber && (
							<button type="button" class="btn btn--secondary" disabled={subscribeBusy} onClick={onUnsubscribe}>
								{t("channels.card.unsubscribeButton")}
							</button>
						)}
					</div>
				)}
			</div>
		</div>
	);
}

// Раскрытие вместо всплывающей панели: панель была на position:absolute с
// физическими top/right, закрывалась по клику вне (два глобальных слушателя
// на document) и перекрывала первый пост. Раскрытие ничего не перекрывает,
// живёт в закреплённой шапке и не требует ни одного слушателя.
export function ChannelAbout({ channelRow }) {
	return (
		<dl class="ch-about box stack" style={{ "--gap": "var(--space-s)", "--pad": "var(--space-s)" }}>
			{channelRow.description && (
				<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<dt>{t("channels.create.descriptionLabel")}</dt>
					<dd>{channelRow.description}</dd>
				</div>
			)}
			{channelRow.rules && (
				<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<dt>{t("channels.create.rulesLabel")}</dt>
					<dd>{channelRow.rules}</dd>
				</div>
			)}
		</dl>
	);
}

// CHANNEL-V2 часть B5 — «Новая запись» переехала в шапку экрана (Screen's
// actions, channel.jsx): composerOpen/onComposerClose приходят пропами
// сверху вместо локального showComposer, кнопка-триггер здесь больше не
// рисуется. C3/C4 — разделители дней и осмысленное пустое состояние.
export function ChannelPostsTab({
	ownerPubkey,
	privKey,
	dbKey,
	channelId,
	isOwner,
	limiter,
	posts,
	hasMore,
	commentCounts,
	reactionCountsByPost,
	onLoadMore,
	onPublished,
	composerOpen,
	onComposerClose,
	onOpenComposer,
}) {
	return (
		<section role="tabpanel" class="stack" style={{ "--gap": "var(--space-s)" }}>
			<div class="ch-toolbar">
				<span class="ch-stats t-hint">{t("channel.sortNewestFirst")}</span>
			</div>
			{isOwner && composerOpen && (
				<PostComposer
					ownerPubkey={ownerPubkey}
					privKey={privKey}
					dbKey={dbKey}
					channelId={channelId}
					limiter={limiter}
					onPublished={() => {
						onComposerClose();
						onPublished();
					}}
					onCancel={onComposerClose}
				/>
			)}
			{hasMore && (
				<button class="btn btn--secondary" type="button" onClick={onLoadMore}>
					{t("channel.loadOlderButton")}
				</button>
			)}
			{posts.length === 0 ? (
				<div class="empty">
					<h2 class="t-title">{t("channel.emptyPostsTitle")}</h2>
					<p class="t-hint">{isOwner ? t("channel.emptyPostsOwnerHint") : t("channel.emptyPostsGuestHint")}</p>
					{isOwner && (
						<button type="button" class="btn btn--primary" onClick={onOpenComposer}>
							<IconPencil /> {t("channel.writePostButton")}
						</button>
					)}
				</div>
			) : (
				<div class="stack" style={{ "--gap": "var(--space-m)" }}>
					{groupByDay([...posts].reverse()).map(({ key, dayLabel, items }) => (
						// Серия правок 5 — посты стали карточками с рамкой, без зазора
						// соседние слипались в одну полосу.
						<section key={key} class="stack" style={{ "--gap": "var(--space-xs)" }}>
							<h2 class="day-sep bar" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
								{dayLabel}
							</h2>
							{items.map((post) => (
								<FeedItem
									key={post.id}
									post={post}
									commentCount={commentCounts[post.id] ?? 0}
									reactionCounts={reactionCountsByPost[post.id]}
									onOpen={() => openChannelPost(channelId, post.id)}
								/>
							))}
						</section>
					))}
				</div>
			)}
		</section>
	);
}
