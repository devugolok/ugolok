import { describe, test, expect, afterEach } from "vitest";
import { render } from "@testing-library/preact";
import { act } from "preact/test-utils";
import ShareSendingStatus from "../../src/ui/screens/files/share-sending-status.jsx";
import { shareSending } from "../../src/ui/signals/files.js";

// Выбор пользователя после прогона 0.0.27 (c): владелец видит, что новый файл ещё уходит читателям общей папки.
describe("плашка «Отправляю читателям общей папки»", () => {
	afterEach(() => {
		shareSending.value = null;
	});

	test("нет отправки — ничего не рисует", () => {
		const { container } = render(<ShareSendingStatus />);
		expect(container.textContent).toBe("");
	});

	test("показывает файл и процент, обновляется и исчезает по сигналу", async () => {
		const { container, getByRole } = render(<ShareSendingStatus />);
		await act(() => {
			shareSending.value = { name: "отчёт.pdf", percent: 40, waiting: 0 };
		});
		const status = getByRole("status");
		expect(status.textContent).toContain("отчёт.pdf");
		expect(status.textContent).toContain("40");
		expect(getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");
		await act(() => {
			shareSending.value = { name: "отчёт.pdf", percent: 100, waiting: 0 };
		});
		expect(getByRole("progressbar").getAttribute("aria-valuenow")).toBe("100");
		await act(() => {
			shareSending.value = null;
		});
		expect(container.textContent).toBe("");
	});
});
