// Режет ленту на кадр. Вызывать сразу после useChatFollow: его useLayoutEffect
// первым ставит scrollTop, и этот хук уже видит низ, а не нулевой кадр.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { buildPrefix, deriveRange, sliceRange, sliceCoversViewport, SLICE_MIN, SLICE_OVERSCAN } from "./message-slice-model.js";

function scrollerOf(node) {
	return node?.closest?.(".content-wrapper") ?? null;
}

export function useMessageSlice(messages, bottomRef, stickIfFollowing, restorePin, scrollIsOwn) {
	const knownRef = useRef(new Map());
	const gapRef = useRef(8);
	const pinRef = useRef(null);
	const stickRef = useRef(stickIfFollowing);
	stickRef.current = stickIfFollowing;
	const restoreRef = useRef(restorePin);
	restoreRef.current = restorePin;
	const ownScrollRef = useRef(scrollIsOwn);
	ownScrollRef.current = scrollIsOwn;
	const heightRef = useRef(0);
	const messagesRef = useRef(messages);
	messagesRef.current = messages;
	const [anchor, setAnchor] = useState(null);
	const anchorRef = useRef(anchor);
	anchorRef.current = anchor;

	const derived = deriveRange(messages, anchor?.id ?? null, anchor?.count ?? 0);
	const prefix = buildPrefix(messages, knownRef.current, gapRef.current);
	const topPx = prefix[derived.start] ?? 0;
	const bottomPx = (prefix[messages.length] ?? 0) - (prefix[derived.end] ?? 0);

	const recomputeRef = useRef(() => {});
	recomputeRef.current = () => {
		const list = messagesRef.current;
		const el = scrollerOf(bottomRef.current);
		if (!el || list.length === 0) return;
		// Прыжок к цитате держит пузырь в DOM, пока он не попадёт в кадр.
		// Иначе следующий пересчёт снимет его раньше, чем лента доедет.
		if (pinRef.current) {
			const pinned = el.querySelector(`.message-list [data-msg-id="${pinRef.current}"]`);
			if (pinned) {
				const host = el.getBoundingClientRect();
				const box = pinned.getBoundingClientRect();
				const seen = box.bottom > host.top && box.top < host.bottom;
				if (!seen) return;
				pinRef.current = null;
			}
		}
		const slice = el.querySelector(".message-slice");
		let dirty = false;
		if (slice) {
			const raw = parseFloat(getComputedStyle(slice).rowGap || getComputedStyle(slice).gap);
			if (Number.isFinite(raw) && Math.abs(raw - gapRef.current) >= 0.5) {
				gapRef.current = raw;
				dirty = true;
			}
		}
		const nodes = el.querySelectorAll(".message-slice [data-msg-id]");
		for (const node of nodes) {
			const id = node.getAttribute("data-msg-id");
			const height = Math.round(node.getBoundingClientRect().height);
			if (height > 0 && Math.abs((knownRef.current.get(id) || 0) - height) >= 2) {
				knownRef.current.set(id, height);
				dirty = true;
			}
		}
		const listNode = el.querySelector(".message-list");
		if (!listNode) return;
		const host = el.getBoundingClientRect();
		const held = deriveRange(list, anchorRef.current?.id ?? null, anchorRef.current?.count ?? 0);
		// Покрытие смотрим по живым пузырям, не по оценке. Оценка выше или
		// ниже реальной высоты заставляла окно прыгать на каждом шаге
		// лёгкой прокрутки, а проставки двигали ленту вверх-вниз.
		if (nodes.length > 0) {
			const first = nodes[0].getBoundingClientRect();
			const last = nodes[nodes.length - 1].getBoundingClientRect();
			const slackPx = Math.min(480, Math.max(160, el.clientHeight * 0.45));
			const covered = sliceCoversViewport({
				firstTop: first.top,
				lastBottom: last.bottom,
				hostTop: host.top,
				hostBottom: host.bottom,
				atStart: held.start === 0,
				atEnd: held.end >= list.length,
				slackPx,
			});
			if (covered) {
				if (!dirty) return;
				setAnchor((prev) => {
					if (!prev || (prev.rev ?? 0) >= 2) return prev;
					return { ...prev, rev: (prev.rev ?? 0) + 1 };
				});
				return;
			}
			const edge = host.top + 1;
			let visible = -1;
			for (let i = 0; i < nodes.length; i++) {
				if (nodes[i].getBoundingClientRect().bottom > edge) {
					const id = nodes[i].getAttribute("data-msg-id");
					visible = list.findIndex((message) => message.msgId === id);
					break;
				}
			}
			const atEnd = held.end >= list.length;
			let from;
			let count;
			if (atEnd) {
				// Хвост не отпускаем: иначе низ переписки сменится проставкой.
				from = Math.max(0, held.start - SLICE_OVERSCAN);
				count = list.length - from;
			} else {
				const size = Math.max(SLICE_MIN, held.end - held.start);
				from = visible >= 0 ? Math.max(0, visible - SLICE_OVERSCAN) : Math.max(0, held.start - SLICE_OVERSCAN);
				count = Math.min(list.length - from, size);
			}
			const id = list[from]?.msgId ?? null;
			setAnchor((prev) => {
				if (prev && prev.id === id && prev.count === count) {
					if (!dirty || (prev.rev ?? 0) >= 2) return prev;
					return { id, count, rev: (prev.rev ?? 0) + 1 };
				}
				return { id, count, rev: 0 };
			});
			return;
		}
		// Ноль ленты — верх содержимого, после padding списка. Первая
		// проставка для этого не годится: у головы списка её нет, и тогда
		// в замер попала бы нижняя проставка.
		const padTop = parseFloat(getComputedStyle(listNode).paddingTop) || 0;
		const viewStart = host.top - (listNode.getBoundingClientRect().top + padTop);
		const viewEnd = viewStart + el.clientHeight;
		const nextPrefix = buildPrefix(list, knownRef.current, gapRef.current);
		const range = sliceRange(nextPrefix, viewStart, viewEnd);
		const id = list[range.start]?.msgId ?? null;
		const count = range.end - range.start;
		setAnchor((prev) => {
			if (prev && prev.id === id && prev.count === count) {
				if (!dirty || (prev.rev ?? 0) >= 2) return prev;
				return { id, count, rev: (prev.rev ?? 0) + 1 };
			}
			return { id, count, rev: 0 };
		});
	};

	useLayoutEffect(() => {
		restoreRef.current?.();
		recomputeRef.current();
		const el = scrollerOf(bottomRef.current);
		if (!el) return;
		const grew = el.scrollHeight - heightRef.current;
		heightRef.current = el.scrollHeight;
		if (grew > 1) stickRef.current?.();
		restoreRef.current?.();
	}, [messages, anchor]);

	useEffect(() => {
		const el = scrollerOf(bottomRef.current);
		if (!el) return undefined;
		let queued = false;
		let alive = true;
		function onScroll() {
			if (ownScrollRef.current?.()) return;
			if (queued) return;
			queued = true;
			// Не rAF: кадр в фоне и в headless опаздывает, и клавиатура
			// успевает снять якорь по старому окну. Микрозадача успевает
			// до следующей отрисовки и до следующего действия.
			queueMicrotask(() => {
				queued = false;
				if (!alive) return;
				recomputeRef.current();
			});
		}
		el.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			alive = false;
			el.removeEventListener("scroll", onScroll);
		};
	}, [messages.length > 0]);

	function reveal(msgId) {
		const list = messagesRef.current;
		const idx = list.findIndex((message) => message.msgId === msgId);
		if (idx < 0) return false;
		const count = Math.max(anchor?.count ?? 0, 24);
		const from = Math.max(0, idx - Math.floor(count / 3));
		pinRef.current = msgId;
		setAnchor({ id: list[from].msgId, count, rev: (anchor?.rev ?? 0) + 1 });
		return true;
	}

	return { start: derived.start, end: derived.end, topPx, bottomPx, reveal };
}
