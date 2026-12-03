// Правила ленты личного чата, без DOM и без React: их проверяют тесты,
// а экран только исполняет. Порог «у низа» тот же, что у комнаты (96px):
// более высокий бабл, измеренный уже ПОСЛЕ вставки, ложно читался как
// «человек ушёл читать историю».

export const NEAR_BOTTOM_PX = 96;

export function compareMessages(a, b) {
	if (a.lamportTs !== b.lamportTs) return a.lamportTs - b.lamportTs;
	if (a.senderPubkey !== b.senderPubkey) return a.senderPubkey < b.senderPubkey ? -1 : 1;
	if (a.id === b.id) return 0;
	return a.id < b.id ? -1 : 1;
}

export function messageAnchor(message) {
	if (!message) return null;
	return { lamportTs: message.lamportTs, senderPubkey: message.senderPubkey, id: message.id };
}

export function isNearBottom(scrollHeight, scrollTop, clientHeight, threshold = NEAR_BOTTOM_PX) {
	if (!(clientHeight > 0) || !(scrollHeight > 0)) return true;
	return scrollHeight - scrollTop - clientHeight <= threshold;
}

// forceStick — своё сообщение или явное «вниз»: жест человека его не отменяет.
// Иначе жест (палец, колесо) важнее, чем «только что был у низа».
export function nextScrollAction({ forceStick = false, wasNearBottom = false, userGesture = false } = {}) {
	if (forceStick) return "stick";
	if (userGesture) return "hold";
	if (wasNearBottom) return "stick";
	return "hold";
}

// Сколько сообщений строго новее якоря — того места, где человек ушёл с низа.
// Старая история, подгруженная сверху, и повтор того же сообщения сюда не входят.
export function unseenBelow(messages, anchor) {
	if (!anchor || !messages?.length) return 0;
	let count = 0;
	for (const message of messages) {
		if (compareMessages(message, anchor) > 0) count += 1;
	}
	return count;
}

// Подгруженный вверх префикс остаётся. Хвост (последние N) берётся заново:
// правки и удаления внутри него уже в свежих строках. Сообщение префикса,
// которое попало внутрь хвоста и исчезло из него, считается удалённым из окна.
export function mergeExpandedWindow(prev, tail) {
	if (!tail || tail.length === 0) return prev ? prev.slice() : [];
	if (!prev || prev.length === 0) return tail.slice();
	const tailIds = new Set(tail.map((message) => message.msgId));
	const tailStart = tail[0];
	const prefix = [];
	for (const message of prev) {
		if (tailIds.has(message.msgId)) continue;
		if (compareMessages(message, tailStart) < 0) prefix.push(message);
	}
	return [...prefix, ...tail];
}

// keepOlderNewcomers — история уже дочитана до самого начала, запоздавшее
// сообщение старше загруженного тоже надо вставить. Иначе оно лежит в ещё
// не открытой части и появится по «загрузить старые».
export function applyChatWindowUpdate(prev, { tail, newcomers = [], updates = [], deletedIds = [], keepOlderNewcomers = false } = {}) {
	let next = mergeExpandedWindow(prev, tail);
	const drop = new Set(deletedIds);
	if (drop.size > 0) next = next.filter((message) => !drop.has(message.msgId));
	if (updates.length > 0) {
		const byId = new Map(updates.map((message) => [message.msgId, message]));
		next = next.map((message) => byId.get(message.msgId) ?? message);
	}
	const have = new Set(next.map((message) => message.msgId));
	const oldest = next[0];
	const extra = [];
	for (const message of newcomers) {
		if (!message?.msgId || have.has(message.msgId) || drop.has(message.msgId)) continue;
		if (!keepOlderNewcomers && oldest && compareMessages(message, oldest) < 0) continue;
		extra.push(message);
		have.add(message.msgId);
	}
	if (extra.length > 0) next = [...next, ...extra].sort(compareMessages);
	return next;
}

export function prefersReducedMotion(matchMedia = globalThis.matchMedia) {
	try {
		return !!matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
	} catch {
		return false;
	}
}

export function scrollJumpBehavior(reduced = prefersReducedMotion()) {
	return reduced ? "auto" : "smooth";
}
