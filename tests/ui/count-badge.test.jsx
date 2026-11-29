import { describe, test, expect } from "vitest";
import { render, screen } from "@testing-library/preact";
import { signal } from "@preact/signals";
import { act } from "preact/test-utils";
import CountBadge from "../../src/ui/components/count-badge.jsx";

describe("CountBadge", () => {
	test("ноль и пустое значение не рисуются, число — рисуется", () => {
		const { container, rerender } = render(<CountBadge count={0} />);
		expect(container.querySelector(".badge")).toBeNull();
		rerender(<CountBadge count={null} />);
		expect(container.querySelector(".badge")).toBeNull();
		rerender(<CountBadge count={3} />);
		expect(screen.getByText("3").className).toBe("badge");
	});

	test("сигнал: бейдж обновляется сам, родитель не перерисовывается", async () => {
		const unread = signal(0);
		let parentRenders = 0;
		function Parent() {
			parentRenders += 1;
			return (
				<nav>
					<CountBadge count={unread} />
				</nav>
			);
		}
		const { container } = render(<Parent />);
		expect(container.querySelector(".badge")).toBeNull();
		await act(() => {
			unread.value = 5;
		});
		expect(container.querySelector(".badge").textContent).toBe("5");
		await act(() => {
			unread.value = 12;
		});
		expect(container.querySelector(".badge").textContent).toBe("12");
		await act(() => {
			unread.value = 0;
		});
		expect(container.querySelector(".badge")).toBeNull();
		expect(parentRenders).toBe(1);
	});

	test("свой класс бейджа", () => {
		render(<CountBadge count={2} class="badge badge--warn" />);
		expect(screen.getByText("2").className).toBe("badge badge--warn");
	});
});
