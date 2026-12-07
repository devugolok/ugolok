// Прокрутка открытой переписки. Решение «держать низ / не трогать» — в
// chat-scroll-model.js. Здесь только исполнение на .content-wrapper.
// scrollIntoView не используем: он прокручивает и предков, не только ленту.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { isNearBottom, messageAnchor, nextScrollAction, unseenBelow } from "../../../core/sync/chat-scroll-model.js";

function scrollerOf(node) {
	return node?.closest?.(".content-wrapper") ?? null;
}

// Пузырь у верхнего края кадра. После прокрутки его надо переснять:
// старый pin относится к другому месту ленты и при росте картинки
// сдвинул бы scrollTop на всю пройденную дистанцию.
function readPin(el) {
	const edge = el.getBoundingClientRect().top + 1;
	const nodes = el.querySelectorAll(".message-list [data-msg-id]");
	for (const node of nodes) {
		const rect = node.getBoundingClientRect();
		if (rect.bottom > edge) return { id: node.getAttribute("data-msg-id"), top: rect.top };
	}
	return null;
}

export function useChatFollow(messages) {
	const bottomRef = useRef(null);
	const wasNearBottomRef = useRef(true);
	const anchorRef = useRef(null);
	const userGestureRef = useRef(false);
	const pointerDownRef = useRef(false);
	const programmaticRef = useRef(false);
	const forceRef = useRef(false);
	const prependRef = useRef(null);
	const pinRef = useRef(null);
	const prevMessagesRef = useRef(messages);
	const messagesRef = useRef(messages);
	messagesRef.current = messages;
	const [newCount, setNewCount] = useState(0);

	function requestStick() {
		forceRef.current = true;
	}

	// Высоту снимаем в тот же момент, что и setState подгрузки, не до await:
	// за время запроса человек мог прокрутить ленту.
	function preparePrepend() {
		const el = scrollerOf(bottomRef.current);
		prependRef.current = { height: el?.scrollHeight ?? 0 };
	}

	// Флаг только на синхронное событие scroll от нашего присвоения.
	// Снимать его на следующем кадре нельзя: кадр в фоне опаздывает,
	// и жест человека проглатывается.
	function assignScroll(el, nextTop) {
		programmaticRef.current = true;
		el.scrollTop = nextTop;
		programmaticRef.current = false;
	}

	// Срез меняет проставки после первой привязки к низу. Пока человек и так
	// у низа и сам ленту не ведёт — догоняем новую высоту. Жест сюда не
	// попадает: иначе лёгкая прокрутка у низа и догоняющий scrollTop
	// тянут ленту в разные стороны несколько раз в секунду.
	function stickIfFollowing() {
		if (nextScrollAction({ wasNearBottom: wasNearBottomRef.current, userGesture: userGestureRef.current }) !== "stick") return;
		const el = scrollerOf(bottomRef.current);
		if (!el) return;
		const max = el.scrollHeight - el.clientHeight;
		if (max - el.scrollTop < 1) return;
		assignScroll(el, el.scrollHeight);
	}

	// Оценка высоты спрятанных пузырей часто выше реальной. Когда срез
	// подменяет проставку настоящими узлами, кадр уезжает. Возвращаем тот
	// пузырь, который уже был под верхним краем.
	function restorePin() {
		if (wasNearBottomRef.current) return;
		const el = scrollerOf(bottomRef.current);
		const pin = pinRef.current;
		if (!el || !pin) return;
		let node = null;
		const nodes = el.querySelectorAll(".message-list [data-msg-id]");
		for (const candidate of nodes) {
			if (candidate.getAttribute("data-msg-id") === pin.id) {
				node = candidate;
				break;
			}
		}
		if (!node) return;
		const shift = node.getBoundingClientRect().top - pin.top;
		if (Math.abs(shift) < 1) return;
		assignScroll(el, el.scrollTop + shift);
	}

	function jumpToLatest() {
		const el = scrollerOf(bottomRef.current);
		if (!el) return;
		assignScroll(el, el.scrollHeight);
		wasNearBottomRef.current = true;
		anchorRef.current = null;
		forceRef.current = false;
		setNewCount(0);
	}

	useEffect(() => {
		const el = scrollerOf(bottomRef.current);
		if (!el) return undefined;
		function markGesture() {
			userGestureRef.current = true;
			clearTimeout(wheelTimer);
			// Дольше одного кадра инерции: палец уже отпущен, а лента ещё едет.
			// Короткий таймер снова включал «держать низ» посреди жеста.
			wheelTimer = setTimeout(() => {
				userGestureRef.current = false;
			}, 480);
		}
		function onScroll() {
			if (programmaticRef.current) return;
			// Палец сам по себе — не уход с низа. Жест начинается, когда лента
			// реально сдвинулась: иначе тап по пузырю замораживает низ и
			// чужое сообщение прячется за краем. Инерция после отрыва пальца
			// тоже жест: она шлёт scroll уже без pointerdown.
			if (pointerDownRef.current || userGestureRef.current) markGesture();
			const near = isNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
			wasNearBottomRef.current = near;
			pinRef.current = readPin(el);
			if (near) {
				anchorRef.current = null;
				setNewCount(0);
				return;
			}
			if (!anchorRef.current) {
				const last = messagesRef.current[messagesRef.current.length - 1];
				if (last) anchorRef.current = messageAnchor(last);
			}
		}
		function gestureOn() {
			pointerDownRef.current = true;
		}
		function gestureOff() {
			pointerDownRef.current = false;
			if (userGestureRef.current) markGesture();
		}
		let wheelTimer = 0;
		function onWheel() {
			markGesture();
		}
		el.addEventListener("scroll", onScroll, { passive: true });
		el.addEventListener("pointerdown", gestureOn);
		el.addEventListener("pointerup", gestureOff);
		el.addEventListener("pointercancel", gestureOff);
		el.addEventListener("wheel", onWheel, { passive: true });
		return () => {
			clearTimeout(wheelTimer);
			el.removeEventListener("scroll", onScroll);
			el.removeEventListener("pointerdown", gestureOn);
			el.removeEventListener("pointerup", gestureOff);
			el.removeEventListener("pointercancel", gestureOff);
			el.removeEventListener("wheel", onWheel);
		};
	}, [messages.length > 0]);

	useLayoutEffect(() => {
		const el = scrollerOf(bottomRef.current);
		const prev = prevMessagesRef.current;
		if (prependRef.current && el) {
			const delta = el.scrollHeight - prependRef.current.height;
			prependRef.current = null;
			if (delta) assignScroll(el, el.scrollTop + delta);
			prevMessagesRef.current = messages;
			return;
		}
		if (!el || messages.length === 0) {
			if (messages.length === 0) {
				anchorRef.current = null;
				setNewCount(0);
			}
			prevMessagesRef.current = messages;
			return;
		}
		const action = nextScrollAction({
			forceStick: forceRef.current && messages.length > 0,
			wasNearBottom: wasNearBottomRef.current,
			userGesture: userGestureRef.current,
		});
		if (action === "stick") {
			forceRef.current = false;
			assignScroll(el, el.scrollHeight);
			wasNearBottomRef.current = true;
			anchorRef.current = null;
			setNewCount(0);
			prevMessagesRef.current = messages;
			return;
		}
		if (!anchorRef.current && prev.length > 0) anchorRef.current = messageAnchor(prev[prev.length - 1]);
		setNewCount(unseenBelow(messages, anchorRef.current));
		prevMessagesRef.current = messages;
	}, [messages]);

	// Рост картинки или клавиатуры. У низа — держим низ. Выше — держим тот
	// пузырь, который уже был под верхним краем, а не уводим ленту вниз.
	useEffect(() => {
		const el = scrollerOf(bottomRef.current);
		if (!el || typeof ResizeObserver === "undefined") return undefined;
		let lastHeight = el.scrollHeight;
		let lastClient = el.clientHeight;
		function stickBottom() {
			assignScroll(el, el.scrollHeight);
		}
		pinRef.current = readPin(el);
		const observer = new ResizeObserver(() => {
			const nextHeight = el.scrollHeight;
			const nextClient = el.clientHeight;
			const delta = nextHeight - lastHeight;
			const clientDelta = nextClient - lastClient;
			lastHeight = nextHeight;
			lastClient = nextClient;
			// Клавиатура меняет высоту окна, не высоту ленты. У низа держим низ.
			// Выше — не сдвигаем: верх кадра и так остаётся на том же пузыре.
			if (programmaticRef.current || userGestureRef.current || prependRef.current) {
				pinRef.current = readPin(el);
				return;
			}
			if (!delta && !clientDelta) {
				pinRef.current = readPin(el);
				return;
			}
			if (wasNearBottomRef.current) {
				stickBottom();
				pinRef.current = readPin(el);
				return;
			}
			if (!delta) {
				pinRef.current = readPin(el);
				return;
			}
			restorePin();
			pinRef.current = readPin(el);
		});
		observer.observe(el);
		const list = el.querySelector(".message-list");
		if (list) observer.observe(list);
		return () => observer.disconnect();
	}, [messages.length > 0]);

	return { bottomRef, newCount, jumpToLatest, preparePrepend, requestStick, stickIfFollowing, restorePin, scrollIsOwn: () => programmaticRef.current };
}
