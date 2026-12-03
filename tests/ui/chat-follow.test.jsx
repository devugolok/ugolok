import { describe, test, expect, beforeEach, vi } from "vitest";
import { render, fireEvent } from "@testing-library/preact";
import { act } from "preact/test-utils";
import { useChatFollow } from "../../src/ui/screens/chat/use-chat-follow.js";

// happy-dom высоту не считает. Метрики вешаем на сам скроллер в ref,
// до useLayoutEffect: геттеры читают data-атрибуты, scrollTop живёт в замыкании.
function bindScroller(el) {
	if (!el || el.dataset.bound === "1") return;
	el.dataset.bound = "1";
	let top = Number(el.dataset.initialTop || 0);
	Object.defineProperty(el, "scrollHeight", {
		configurable: true,
		get: () => Number(el.dataset.boxHeight || 0),
	});
	Object.defineProperty(el, "clientHeight", {
		configurable: true,
		get: () => Number(el.dataset.boxClient || 0),
	});
	Object.defineProperty(el, "scrollTop", {
		configurable: true,
		get: () => top,
		set: (value) => {
			top = Number(value);
			el.dataset.top = String(top);
		},
	});
	el.dataset.top = String(top);
}

function msg(lamportTs, msgId) {
	return { lamportTs, msgId, id: msgId, senderPubkey: "alice", text: msgId };
}

function Probe({ messages, box, api }) {
	const follow = useChatFollow(messages);
	api.current = follow;
	return (
		<div
			class="content-wrapper"
			data-box-height={box.height}
			data-box-client={box.client}
			data-initial-top={box.top}
			ref={bindScroller}
		>
			<div class="message-list">
				{messages.map((message) => (
					<div key={message.msgId} data-msg-id={message.msgId}>
						{message.text}
					</div>
				))}
				{follow.newCount > 0 ? (
					<button type="button" class="chat-jump" onClick={follow.jumpToLatest}>
						{follow.newCount}
					</button>
				) : null}
				<div ref={follow.bottomRef} />
			</div>
		</div>
	);
}

function scroller() {
	return document.querySelector(".content-wrapper");
}

function top() {
	return Number(scroller().dataset.top);
}

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.stubGlobal("requestAnimationFrame", (cb) => {
		Promise.resolve().then(() => cb(0));
		return 1;
	});
});

async function flush() {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

describe("прокрутка ленты чата", () => {
	test("первая лента прилипает к низу, счётчик пуст", async () => {
		const api = { current: null };
		render(<Probe messages={[msg(1, "a"), msg(2, "b")]} box={{ height: 2000, client: 400, top: 0 }} api={api} />);
		expect(top()).toBe(2000);
		expect(document.querySelector(".chat-jump")).toBeNull();
	});

	test("у низа новое сообщение держит низ", async () => {
		const api = { current: null };
		const box = { height: 2000, client: 400, top: 0 };
		const view = render(<Probe messages={[msg(1, "a")]} box={box} api={api} />);
		await flush();
		box.height = 2400;
		view.rerender(<Probe messages={[msg(1, "a"), msg(2, "b")]} box={box} api={api} />);
		expect(top()).toBe(2400);
		expect(document.querySelector(".chat-jump")).toBeNull();
	});

	test("выше низа новое не утягивает вниз и копится в счётчике", async () => {
		const api = { current: null };
		const box = { height: 2000, client: 400, top: 0 };
		const first = [msg(1, "a"), msg(2, "b")];
		const view = render(<Probe messages={first} box={box} api={api} />);
		await flush();
		scroller().scrollTop = 100;
		fireEvent.scroll(scroller());
		view.rerender(<Probe messages={[...first, msg(3, "c"), msg(4, "d"), msg(5, "e")]} box={box} api={api} />);
		expect(top()).toBe(100);
		expect(document.querySelector(".chat-jump").textContent).toBe("3");
	});

	test("кнопка и возврат к низу обнуляют счётчик", async () => {
		const api = { current: null };
		const box = { height: 2000, client: 400, top: 0 };
		const first = [msg(1, "a")];
		const view = render(<Probe messages={first} box={box} api={api} />);
		await flush();
		scroller().scrollTop = 100;
		fireEvent.scroll(scroller());
		view.rerender(<Probe messages={[...first, msg(2, "b")]} box={box} api={api} />);
		fireEvent.click(document.querySelector(".chat-jump"));
		expect(top()).toBe(2000);
		expect(document.querySelector(".chat-jump")).toBeNull();
		await flush();

		scroller().scrollTop = 100;
		fireEvent.scroll(scroller());
		view.rerender(<Probe messages={[msg(1, "a"), msg(2, "b"), msg(3, "c")]} box={box} api={api} />);
		expect(document.querySelector(".chat-jump").textContent).toBe("1");
		scroller().scrollTop = 2000 - 400 - 10;
		fireEvent.scroll(scroller());
		expect(document.querySelector(".chat-jump")).toBeNull();
	});

	test("подгрузка старых сдвигает scrollTop на прирост высоты", async () => {
		const api = { current: null };
		const box = { height: 5000, client: 400, top: 0 };
		const tail = [msg(10, "j"), msg(11, "k")];
		const view = render(<Probe messages={tail} box={box} api={api} />);
		await flush();
		scroller().scrollTop = 400;
		fireEvent.scroll(scroller());
		api.current.preparePrepend();
		box.height = 5800;
		view.rerender(<Probe messages={[msg(8, "h"), msg(9, "i"), ...tail]} box={box} api={api} />);
		expect(top()).toBe(1200);
		expect(document.querySelector(".chat-jump")).toBeNull();
	});

	test("палец без сдвига не прячет новое сообщение", async () => {
		const api = { current: null };
		const box = { height: 2000, client: 400, top: 0 };
		const view = render(<Probe messages={[msg(1, "a")]} box={box} api={api} />);
		await flush();
		fireEvent.pointerDown(scroller());
		box.height = 2400;
		view.rerender(<Probe messages={[msg(1, "a"), msg(2, "b")]} box={box} api={api} />);
		expect(top()).toBe(2400);
		expect(document.querySelector(".chat-jump")).toBeNull();
	});

	test("сдвиг пальцем вверх важнее «был у низа»", async () => {
		const api = { current: null };
		const box = { height: 2000, client: 400, top: 0 };
		const first = [msg(1, "a")];
		const view = render(<Probe messages={first} box={box} api={api} />);
		await flush();
		fireEvent.pointerDown(scroller());
		scroller().scrollTop = 100;
		fireEvent.scroll(scroller());
		box.height = 2400;
		view.rerender(<Probe messages={[...first, msg(2, "b")]} box={box} api={api} />);
		expect(top()).toBe(100);
		expect(document.querySelector(".chat-jump").textContent).toBe("1");
	});

	test("своё сообщение возвращает вниз даже во время жеста", async () => {
		const api = { current: null };
		const box = { height: 2000, client: 400, top: 0 };
		const first = [msg(1, "a")];
		const view = render(<Probe messages={first} box={box} api={api} />);
		await flush();
		scroller().scrollTop = 50;
		fireEvent.scroll(scroller());
		fireEvent.pointerDown(scroller());
		api.current.requestStick();
		box.height = 2600;
		view.rerender(<Probe messages={[...first, msg(2, "mine")]} box={box} api={api} />);
		expect(top()).toBe(2600);
		expect(document.querySelector(".chat-jump")).toBeNull();
	});

	test("пустая лента гасит счётчик", async () => {
		const api = { current: null };
		const box = { height: 2000, client: 400, top: 0 };
		const view = render(<Probe messages={[msg(1, "a")]} box={box} api={api} />);
		await flush();
		scroller().scrollTop = 20;
		fireEvent.scroll(scroller());
		view.rerender(<Probe messages={[msg(1, "a"), msg(2, "b")]} box={box} api={api} />);
		expect(document.querySelector(".chat-jump")).not.toBeNull();
		box.height = 0;
		view.rerender(<Probe messages={[]} box={box} api={api} />);
		expect(document.querySelector(".chat-jump")).toBeNull();
	});
});
