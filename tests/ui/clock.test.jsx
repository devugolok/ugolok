import { describe, test, expect, vi } from "vitest";
import { render } from "@testing-library/preact";
import { act } from "preact/test-utils";
import { now, useClock, startClock, wakeClockAt, clockUsers, CLOCK_TICK_MS } from "../../src/ui/signals/clock.js";

function Clock({ onRender }) {
	const t = useClock();
	onRender(t);
	return <time>{t}</time>;
}

describe("общие часы (signals/clock.js)", () => {
	test("один таймер на всех: два компонента — одна подписка часов, уход последнего её снимает", async () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const renders = [];
		const a = render(<Clock onRender={(t) => renders.push(["a", t])} />);
		const b = render(<Clock onRender={(t) => renders.push(["b", t])} />);
		expect(clockUsers()).toBe(2);
		expect(vi.getTimerCount()).toBe(1);
		await act(() => {
			vi.advanceTimersByTime(CLOCK_TICK_MS);
		});
		expect(a.container.textContent).toBe(String(1_000_000 + CLOCK_TICK_MS));
		expect(b.container.textContent).toBe(String(1_000_000 + CLOCK_TICK_MS));
		a.unmount();
		expect(clockUsers()).toBe(1);
		b.unmount();
		expect(clockUsers()).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("первый подписчик сразу получает свежее время, а не устаревшее", async () => {
		vi.useFakeTimers({ now: 5_000 });
		now.value = 1; // давно никто не смотрел на часы
		const { container } = render(<Clock onRender={() => {}} />);
		await act(() => {});
		expect(container.textContent).toBe("5000");
	});

	test("wakeClockAt: точное пробуждение к сроку, отмена снимает таймер", () => {
		vi.useFakeTimers({ now: 10_000 });
		const stop = startClock();
		const cancel = wakeClockAt(10_000 + 7_000);
		vi.advanceTimersByTime(6_999);
		expect(now.value).toBe(10_000);
		vi.advanceTimersByTime(1);
		expect(now.value).toBe(17_000);
		expect(wakeClockAt(1_000)).toBeTypeOf("function"); // срок в прошлом — ничего не ставит
		cancel();
		stop();
		stop(); // повторная отписка безопасна
		expect(clockUsers()).toBe(0);
	});
});
