import { describe, test, expect, beforeEach } from "vitest";
import { render, screen } from "@testing-library/preact";
import { act } from "preact/test-utils";
import UpdateBanner from "../../src/ui/components/update-banner.jsx";
import { updateAvailable, updateState } from "../../src/ui/signals/app-update.js";
import { IDLE_UPDATE_STATE } from "../../src/domain/app-update.js";
import { APP_VERSION, BUILD_HASH } from "../../src/config.js";

// Живой прогон 0.0.27 (прод, 2026-10-21): плашка «Обновление готово, 0.0.27 → 0.0.27» с просьбой
// перезапуститься и висела fixed-тостом поверх поля ввода и строки записи голосового.
describe("UpdateBanner", () => {
	beforeEach(() => {
		updateAvailable.value = false;
		updateState.value = IDLE_UPDATE_STATE;
	});

	test("та же версия и сборка, что запущена, — плашки нет (ни «готово», ни «скачиваю»)", async () => {
		const { container } = render(<UpdateBanner />);
		await act(() => {
			updateAvailable.value = true;
			updateState.value = { phase: "ready", loaded: 1, total: 1, newVersion: APP_VERSION, newHash: BUILD_HASH };
		});
		expect(container.querySelector(".update-banner")).toBeNull();
		await act(() => {
			updateState.value = { ...updateState.value, phase: "downloading" };
		});
		expect(container.querySelector(".update-banner")).toBeNull();
	});

	test("другая сборка — плашка с версиями и кнопкой перезапуска", async () => {
		const { container } = render(<UpdateBanner />);
		await act(() => {
			updateState.value = { phase: "ready", loaded: 1, total: 1, newVersion: "9.9.9", newHash: "abcdef0" };
		});
		expect(container.querySelector(".update-banner")).not.toBeNull();
		expect(screen.getByRole("region")).toBeTruthy();
		expect(container.textContent).toContain("9.9.9 (abcdef0)");
		expect(screen.getByRole("button")).toBeTruthy();
	});

	test("плашка — полоса в потоке, а не fixed-тост поверх поля ввода (.toast-host)", async () => {
		const { container } = render(<UpdateBanner />);
		await act(() => {
			updateState.value = { phase: "downloading", loaded: 1, total: 10, newVersion: "9.9.9", newHash: "abcdef0" };
		});
		const banner = container.querySelector(".update-banner");
		expect(banner).not.toBeNull();
		expect(banner.classList.contains("toast-host")).toBe(false);
		expect(container.querySelector(".toast-host")).toBeNull();
		expect(screen.getByRole("progressbar")).toBeTruthy();
	});
});
