// «Быстрая связь»: пул тихих <audio> для автовоспроизведения голосов и автопрокрутка ленты комнаты.
import { describe, test, expect, vi, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/preact";
import { unlockAudioPool, destroyAudioPoolRefs, withTimeout } from "../../src/ui/screens/quick/audio-pool.js";
import { useRoomAutoscroll } from "../../src/ui/screens/quick/use-room-autoscroll.js";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

describe("пул тихих <audio>", () => {
	test("разблокировка создаёт нужное число скрытых элементов и запускает их; повторная — не плодит новые", async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
		vi.stubGlobal("AudioContext", undefined);
		vi.stubGlobal("webkitAudioContext", undefined);
		const refs = { poolRef: { current: null }, ctxRef: { current: null } };
		await unlockAudioPool(refs, 3);
		expect(document.querySelectorAll("audio")).toHaveLength(3);
		expect(refs.poolRef.current).toHaveLength(3);
		expect(play).toHaveBeenCalledTimes(3);
		await unlockAudioPool(refs, 3);
		expect(document.querySelectorAll("audio")).toHaveLength(3);
		expect(play).toHaveBeenCalledTimes(6);
	});

	test("зависший play() не держит вход в голос дольше таймаута", async () => {
		vi.useFakeTimers();
		const done = vi.fn();
		withTimeout(new Promise(() => {}), 1500).then(done);
		await vi.advanceTimersByTimeAsync(1499);
		expect(done).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toHaveBeenCalled();
		vi.useRealTimers();
	});

	test("уборка удаляет элементы из страницы и закрывает AudioContext", async () => {
		vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
		const close = vi.fn();
		class FakeAC {
			state = "running";
			resume = async () => {};
			createBuffer = () => ({});
			createBufferSource = () => ({ connect() {}, start() {} });
			destination = {};
			close = close;
		}
		vi.stubGlobal("AudioContext", FakeAC);
		const refs = { poolRef: { current: null }, ctxRef: { current: null } };
		await unlockAudioPool(refs, 2);
		expect(refs.ctxRef.current).toBeInstanceOf(FakeAC);
		destroyAudioPoolRefs(refs);
		expect(document.querySelectorAll("audio")).toHaveLength(0);
		expect(refs.poolRef.current).toBeNull();
		expect(refs.ctxRef.current).toBeNull();
		expect(close).toHaveBeenCalledOnce();
	});
});

describe("автопрокрутка ленты комнаты", () => {
	let api;
	function Feed({ messages }) {
		api = useRoomAutoscroll(messages, "in-room");
		return <div ref={api.messagesScrollRef} data-testid="feed" />;
	}
	function geometry(el, { scrollHeight, clientHeight, scrollTop }) {
		Object.defineProperty(el, "scrollHeight", { configurable: true, value: scrollHeight });
		Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight });
		el.scrollTop = scrollTop;
	}

	test("первая загрузка — вниз; читает историю выше — не дёргаем; вернулся к низу — снова вниз", () => {
		const { getByTestId, rerender } = render(<Feed messages={[]} />);
		const el = getByTestId("feed");
		geometry(el, { scrollHeight: 1000, clientHeight: 200, scrollTop: 0 });
		rerender(<Feed messages={[{ id: "1" }]} />);
		expect(el.scrollTop).toBe(1000);

		geometry(el, { scrollHeight: 1200, clientHeight: 200, scrollTop: 100 });
		el.dispatchEvent(new Event("scroll"));
		rerender(<Feed messages={[{ id: "1" }, { id: "2" }]} />);
		expect(el.scrollTop).toBe(100);

		// тот же последний id (новая ссылка на массив раз в секунду) — ничего не делаем
		geometry(el, { scrollHeight: 1200, clientHeight: 200, scrollTop: 990 });
		el.dispatchEvent(new Event("scroll"));
		rerender(<Feed messages={[{ id: "1" }, { id: "2" }]} />);
		expect(el.scrollTop).toBe(990);

		rerender(<Feed messages={[{ id: "1" }, { id: "2" }, { id: "3" }]} />);
		expect(el.scrollTop).toBe(1200);
	});

	test("новая комната (сброс) — первое сообщение снова прокручивает вниз, даже если в прежней читали историю", () => {
		const { getByTestId, rerender } = render(<Feed messages={[{ id: "a" }]} />);
		const el = getByTestId("feed");
		geometry(el, { scrollHeight: 1000, clientHeight: 200, scrollTop: 0 });
		el.dispatchEvent(new Event("scroll"));
		api.resetAutoscroll();
		rerender(<Feed messages={[{ id: "b" }]} />);
		expect(el.scrollTop).toBe(1000);
	});
});
