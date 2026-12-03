import MessageBubble from "../../components/message-bubble.jsx";
import { t } from "../../signals/i18n.js";
import { avatarTone, initialOf } from "./helpers.js";

// Часть экрана Quick Connect (см. index.jsx) — вынесено при разбиении quick.jsx на папку, без изменения поведения.

// Лента сообщений комнаты (серии одного автора — аватар и имя только у первого).
export default function RoomMessages({ messages, selfPubkey }) {
	return messages.map((m, i) => {
		const own = m.pubkey === selfPubkey;
		// Серия — подряд идущие сообщения одного человека: имя и
		// аватар только у первого, у остальных пустое место той
		// же ширины, чтобы пузыри не скакали.
		const first = i === 0 || messages[i - 1].pubkey !== m.pubkey;
		const tone = avatarTone(m.pubkey);
		const name = m.nick || t("quick.anonymousNick");
		return (
			<div
				key={m.id}
				class={`quick-msg bar${own ? " quick-msg--own" : ""}${first ? " quick-msg--first" : ""}`}
				data-tone={tone}
				style={{ "--gap": "var(--space-2xs)", "--align": "end" }}
			>
				{!own &&
					(first ? (
						<span class="quick-ava quick-ava--sm rigid" data-tone={tone} aria-hidden="true">
							<span class="quick-ava__letter">{initialOf(name)}</span>
						</span>
					) : (
						<span class="quick-msg__spacer rigid" aria-hidden="true" />
					))}
				<MessageBubble
					message={{ msgId: m.id, text: m.text, sentAt: Math.floor(m.createdAt / 1000), deleted: false, edited: false }}
					isOwn={own}
					senderName={!own && first ? name : undefined}
				/>
			</div>
		);
	});
}
