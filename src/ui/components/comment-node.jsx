import { useState, useEffect } from "preact/hooks";
import { t } from "../signals/i18n.js";
import ActionsMenu from "./actions-menu.jsx";
import ModerationActions from "./moderation-actions.jsx";
import { ReplyQuote } from "./message-bubble.jsx";
import MarkdownView from "./markdown-view.jsx";
import StickerView from "./sticker-view.jsx";
import AttachmentView from "./attachment-view.jsx";
import BubbleAttachmentCluster, { BubbleFileChips } from "./bubble-attachment-cluster.jsx";
import { planBubbleAttachments } from "./bubble-attachment-plan.js";
import EmojiGlyph from "./emoji-glyph.jsx";
import { commentAuthorInfo, CommentComposer } from "./channel-shared.jsx";
import { formatDateTime } from "./post-card.jsx";
import { buildReplyTo } from "../../domain/messaging/reply.js";
import { summarizeReactions } from "../../domain/messaging/reactions.js";
import { parseStickerKey } from "../../domain/content/sticker.js";
import { emojiIdToChannelReaction } from "../../domain/content/reactions.js";
import { LIKE_EMOJI_ID, likeState, nextLikeReaction } from "../../domain/content/comment-like.js";
import { commentQuoteRequest } from "../signals/channel-reply.js";
import Avatar from "./avatar.jsx";
import IconCornerBack from "../icons/corner-back.jsx";
import IconHeart from "../icons/heart.jsx";
import IconHeartFill from "../icons/heart-fill.jsx";
import IconDotsHorizontal from "../icons/dots-horizontal.jsx";
import IconSmiley from "../icons/smiley.jsx";
import { REACTION_IDS } from "../../domain/content/emoji-pack.js";

// Комментарий канала — вариант «Нить» (выбран владельцем 2026-10-29): без пузыря.
//   шапка  — маленький аватар, имя, значок «автор» (автор записи), время — одной строкой;
//   текст  — на всю ширину колонки под шапкой (цитата, вложения, стикер — как в чате);
//   подвал — тихая строка: «Ответить» · ♡ N · смайлик · чипы других реакций · «⋯» (модерация).
//            Сердечко — быстрый лайк, реакция канала ❤️: контур, пока моего ❤️ нет, залито акцентом,
//            когда есть (comment-like.js). Смайлик — пикер остальных реакций (как у пузыря чата).
//            Реакция одна на человека: выбор в пикере заменяет моё ❤️ и наоборот.
//            Отказ лимитера (3 реакции за 5 с) показывается здесь же, под подвалом (reactionError).
// Ответы — ветка ниже с отступом и тонкой линией слева (comments.css). «Ответить» открывает форму
// прямо под комментарием. Выделение текста -> «Цитировать» ищет .cmt__body[data-msg-id] (quote-selection-button.jsx).
export default function CommentNode({
	comment,
	canComment,
	canReact,
	ownerPubkey,
	privKey,
	dbKey,
	channelId,
	channelOwnerPubkey,
	postId,
	postAuthorPubkey,
	limiter,
	onChanged,
	highlightCommentId,
	onOpenAttachment,
	reactionMapByTarget,
	onToggleReaction,
	reactionError,
}) {
	const [replying, setReplying] = useState(false);
	const [quote, setQuote] = useState(null); // replyTo с выделенным фрагментом, если форму открыли через «Цитировать»
	const isOwnComment = comment.authorPubkey === ownerPubkey;
	const isTarget = comment.id === highlightCommentId;
	const isOP = comment.authorPubkey === postAuthorPubkey;
	const author = commentAuthorInfo(comment.authorPubkey);

	// «Цитировать» выделенное в этом комментарии (кнопка общая на странице, адресуется по id комментария)
	const request = commentQuoteRequest.value;
	useEffect(() => {
		if (!request || request.commentId !== comment.id) return;
		commentQuoteRequest.value = null;
		if (!canComment) return;
		setQuote(buildReplyTo({ msgId: comment.id, senderPubkey: comment.authorPubkey, text: comment.text, attachments: comment.attachments }, request.text));
		setReplying(true);
	}, [request]);

	function jumpToMessage(id) {
		const el = document.getElementById(`comment-${id}`)?.querySelector(".cmt__box");
		if (!el) return;
		el.scrollIntoView({ block: "center", behavior: "smooth" });
		el.classList.add("is-jump-target");
		setTimeout(() => el.classList.remove("is-jump-target"), 1600);
	}

	const reactions = reactionMapByTarget?.get(comment.id);
	const like = likeState(reactions, ownerPubkey);
	const otherReactions = summarizeReactions(reactions, ownerPubkey).filter((r) => r.id !== LIKE_EMOJI_ID);
	const myReactionId = reactions?.[ownerPubkey]?.id ?? null;
	const toggle = (emoji) => onToggleReaction("comment", comment.id, postId, emoji);
	const plan = planBubbleAttachments(comment.attachments);
	const open = (a) => onOpenAttachment?.(a, { commentId: comment.id });
	const hasAttach = plan.visual.length + plan.files.length + plan.audios.length + plan.voices.length > 0;
	const replyAuthorName = (pubkey) => (pubkey === ownerPubkey ? t("message.replyYou") : commentAuthorInfo(pubkey).name);
	const time = typeof comment.createdAt === "number" ? formatDateTime(comment.createdAt) : null;

	return (
		<li id={`comment-${comment.id}`} class={`cmt${isTarget ? " is-target-comment" : ""}${replying ? " is-replying" : ""}${isOwnComment ? " cmt--own" : ""}`}>
			<article class="cmt__box">
				<header class="cmt__head">
					<Avatar src={author.avatar} name={author.name} size="xs" />
					<span class={author.isNpub ? "cmt__name cmt__name--npub" : "cmt__name"}>{author.name}</span>
					{isOP && <span class="cmt__op">{t("channel.comment.authorBadge")}</span>}
					{time && (
						<time class="cmt__time" dateTime={new Date(comment.createdAt * 1000).toISOString()}>
							{time}
						</time>
					)}
				</header>
				<div class="cmt__body" data-msg-id={comment.id}>
					{comment.replyTo && <ReplyQuote replyTo={comment.replyTo} authorName={replyAuthorName(comment.replyTo.senderPubkey)} onJump={jumpToMessage} />}
					<BubbleAttachmentCluster plan={plan} onOpen={open} />
					<BubbleFileChips plan={plan} onOpen={open} />
					{plan.voices.map((a, i) => (
						<AttachmentView key={`voice-${i}`} attachment={a} />
					))}
					{comment.text &&
						(hasAttach ? (
							<div class="bubble-caption">{parseStickerKey(comment.text) ? <StickerView text={comment.text} /> : <MarkdownView source={comment.text} profile="lite" />}</div>
						) : parseStickerKey(comment.text) ? (
							<StickerView text={comment.text} />
						) : (
							<MarkdownView source={comment.text} profile="lite" />
						))}
				</div>
				<footer class="cmt__foot">
					{canComment && (
						<button
							type="button"
							class="cmt__act cmt__reply"
							aria-expanded={replying}
							onClick={() => {
								setQuote(null);
								setReplying((v) => !v);
							}}
						>
							<IconCornerBack />
							{t("channel.comment.replyButton")}
						</button>
					)}
					{(canReact || like.count > 0) && (
						<button
							type="button"
							class={`cmt__act cmt__like${like.liked ? " is-liked" : ""}`}
							aria-pressed={like.liked}
							aria-label={t("channel.comment.likeAria", { count: like.count })}
							disabled={!canReact}
							onClick={() => toggle(nextLikeReaction(reactions, ownerPubkey))}
						>
							{like.liked ? <IconHeartFill /> : <IconHeart />}
							{like.count > 0 && <span class="cmt__count">{like.count}</span>}
						</button>
					)}
					{canReact && (
						<ActionsMenu label={t("message.reactButton")} icon={IconSmiley} summaryClass="cmt__act cmt__react" popClass="reaction-picker-pop">
							{REACTION_IDS.map((id) => (
								<button key={id} type="button" onClick={() => toggle(id === myReactionId ? null : emojiIdToChannelReaction(id))} aria-label={id.replace(/-/g, " ")} aria-pressed={id === myReactionId}>
									<EmojiGlyph id={id} />
								</button>
							))}
						</ActionsMenu>
					)}
					{otherReactions.map((r) => (
						<button
							key={r.id}
							type="button"
							class={`reaction-chip cmt__chip${r.mine ? " is-mine" : ""}`}
							disabled={!canReact}
							aria-pressed={r.mine}
							aria-label={t("message.reactionChipAria", { emoji: r.id.replace(/-/g, " "), count: r.count })}
							onClick={() => toggle(r.mine ? null : emojiIdToChannelReaction(r.id))}
						>
							<EmojiGlyph id={r.id} />
							{r.count > 1 && <span class="reaction-chip__count">{r.count}</span>}
						</button>
					))}
					{!isOwnComment && (
						<ActionsMenu label={t("channel.comment.moreActionsAria", { name: author.name })} icon={IconDotsHorizontal} summaryClass="cmt__act cmt__more">
							<ModerationActions
								viewerPubkey={ownerPubkey}
								viewerPrivKey={privKey}
								channelOwnerPubkey={channelOwnerPubkey}
								channelId={channelId}
								targetPubkey={comment.authorPubkey}
								contentType="comment"
								contentId={comment.id}
								contentText={comment.text}
							/>
						</ActionsMenu>
					)}
				</footer>
				{reactionError?.targetId === comment.id && (
					<p role="alert" class="cmt__error">
						{reactionError.message}
					</p>
				)}
				{replying && (
					<div class="cmt-reply-form">
						<CommentComposer
							ownerPubkey={ownerPubkey}
							privKey={privKey}
							dbKey={dbKey}
							channelId={channelId}
							postId={postId}
							parentId={comment.id}
							limiter={limiter}
							autoFocus
							replyToName={author.name}
							quote={quote}
							onSubmitted={() => {
								setReplying(false);
								setQuote(null);
								onChanged();
							}}
							onCancel={() => {
								setReplying(false);
								setQuote(null);
							}}
						/>
					</div>
				)}
			</article>
			{comment.replies.length > 0 && (
				<ul class="cmt-list cmt-list--replies">
					{comment.replies.map((reply) => (
						<CommentNode
							key={reply.id}
							comment={reply}
							canComment={canComment}
							canReact={canReact}
							ownerPubkey={ownerPubkey}
							privKey={privKey}
							dbKey={dbKey}
							channelId={channelId}
							channelOwnerPubkey={channelOwnerPubkey}
							postId={postId}
							postAuthorPubkey={postAuthorPubkey}
							limiter={limiter}
							onChanged={onChanged}
							highlightCommentId={highlightCommentId}
							onOpenAttachment={onOpenAttachment}
							reactionMapByTarget={reactionMapByTarget}
							onToggleReaction={onToggleReaction}
							reactionError={reactionError}
						/>
					))}
				</ul>
			)}
		</li>
	);
}
