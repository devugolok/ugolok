// «Переписка ещё не создана, сообщение уйдёт, когда собеседник её создаст» — какие свои сообщения
// на самом деле ждут коммиттера (или другого своего устройства).
//
// Живой прогон 0.0.27 (прод, 2026-10-21): после отправки голосового в давно существующую переписку
// эта плашка мигала на ~1 с. Причина: sendChatMessageAction (signals/chats.js) кладёт строку в
// messages со статусом "queued" ДО сети — так сообщение видно сразу, — а watchChatMessages
// (core/sync/lazy-chat.js) перечитывает окно на появление этой строки, пока отправка ещё идёт.
// "queued" значит лишь «ещё не отправлено». Ждёт коммиттера только то сообщение, которое лежит в
// очереди pendingOutgoingMessages (туда его кладёт ветка errors.awaiting* после ensureChatEstablished).
export function selectAwaitingCommitter(messages, ownerPubkey, pendingMsgIds) {
	if (!pendingMsgIds || pendingMsgIds.size === 0) return [];
	return (messages ?? []).filter((m) => m.senderPubkey === ownerPubkey && m.status === "queued" && pendingMsgIds.has(m.msgId));
}
