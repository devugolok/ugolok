// Окно чата и часы: тик (раз в 30 с) перерисовывает только подписи, зависящие от времени
// (screens/chat/clock-labels.jsx), а не всё окно; без таких подписей часы не идут вовсе.
import { describe, test, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/preact";
import { act } from "preact/test-utils";
import { LastSeenLabel, AwaitingCommitterRow } from "../../src/ui/screens/chat/clock-labels.jsx";
import { clockUsers, CLOCK_TICK_MS } from "../../src/ui/signals/clock.js";
import { CHAT_OPEN_RESEND_AFTER_MS } from "../../src/domain/messaging/chat-open-resend.js";
import { readFileSync } from "node:fs";

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("часы в окне чата", () => {
	test("тик обновляет «был в сети», но не перерисовывает родителя", async () => {
		const start = new Date(2026, 9, 21, 12, 0, 0).getTime();
		vi.useFakeTimers({ now: start });
		let parentRenders = 0;
		function Parent() {
			parentRenders += 1;
			return <LastSeenLabel lastSeenAt={Math.floor(start / 1000) - 30} />;
		}
		const { container } = render(<Parent />);
		await act(() => {});
		const before = container.textContent;
		const rendersBefore = parentRenders;
		expect(before).not.toBe("");
		expect(clockUsers()).toBe(1);
		for (let i = 0; i < 10; i++) {
			await act(() => {
				vi.advanceTimersByTime(CLOCK_TICK_MS);
			});
		}
		expect(container.textContent).not.toBe(before); // 5 минут спустя подпись другая
		expect(parentRenders).toBe(rendersBefore);
	});

	test("без подписей, зависящих от времени, часы не подписаны", () => {
		render(<p>лента</p>);
		expect(clockUsers()).toBe(0);
	});

	test("«ждёт N мин»: кнопка «повторить» появляется ровно к сроку, нажатие уходит наверх", async () => {
		const start = 1_800_000_000_000;
		vi.useFakeTimers({ now: start });
		const onResend = vi.fn();
		render(<AwaitingCommitterRow oldestQueuedAt={start / 1000} resendState={null} onResend={onResend} />);
		await act(() => {});
		expect(screen.getByRole("status").textContent).toMatch(/\S/);
		expect(screen.queryByRole("button")).toBeNull();
		await act(() => {
			vi.advanceTimersByTime(CHAT_OPEN_RESEND_AFTER_MS - 1);
		});
		expect(screen.queryByRole("button")).toBeNull();
		await act(() => {
			vi.advanceTimersByTime(1);
		});
		const btn = screen.getByRole("button");
		btn.click();
		expect(onResend).toHaveBeenCalledTimes(1);
	});

	test("окно чата само часы не читает (только через clock-labels.jsx)", () => {
		const src = readFileSync(`${process.cwd()}/src/ui/screens/chat/chat-window.jsx`, "utf8");
		expect(src).not.toMatch(/useClock\(|nowTick|now\.value/);
	});
});
