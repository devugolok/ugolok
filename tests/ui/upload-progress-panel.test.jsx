import { describe, test, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/preact";
import UploadProgressPanel, { uploadWaitingLabel } from "../../src/ui/screens/files/upload-progress-panel.jsx";
import { t } from "../../src/ui/signals/i18n.js";

// Панель загрузки файлов («Файлы»): строка на каждый файл, стадия, полоса, итог, отмена.
describe("панель загрузки файлов", () => {
	const rows = (container) => [...container.querySelectorAll("tbody tr")];

	test("строка на каждый файл в исходном порядке, полоса показывает процент", () => {
		const { container } = render(
			<UploadProgressPanel
				files={[
					{ name: "a.jpg", percent: 30, status: "active", stage: "Загрузка" },
					{ name: "b.pdf", percent: 0, status: "active" },
				]}
				onCancel={() => {}}
			/>,
		);
		const r = rows(container);
		expect(r.map((tr) => tr.querySelector(".upload-progress-table__name").firstChild.textContent)).toEqual(["a.jpg", "b.pdf"]);
		expect(r[0].querySelector(".upload-progress-bar__fill").style.inlineSize).toBe("30%");
		expect(r[0].textContent).toContain("Загрузка");
		expect(r[1].querySelector(".upload-progress-table__stage")).toBeNull();
	});

	test("готово — галочка, ошибка — крестик, стадия у завершённых не показывается", () => {
		const { container } = render(
			<UploadProgressPanel
				files={[
					{ name: "ok.txt", percent: 100, status: "done", stage: "Загрузка" },
					{ name: "bad.txt", percent: 40, status: "error", stage: "Загрузка" },
				]}
				onCancel={() => {}}
			/>,
		);
		const [ok, bad] = rows(container);
		expect(ok.querySelector(".upload-progress-table__done")).not.toBeNull();
		expect(ok.querySelector(".upload-progress-bar")).toBeNull();
		expect(bad.querySelector(".upload-progress-table__error")).not.toBeNull();
		expect(ok.querySelector(".upload-progress-table__stage")).toBeNull();
		expect(bad.querySelector(".upload-progress-table__stage")).toBeNull();
	});

	test("панель — живая область (role=status), «Отменить» вызывает отмену", () => {
		const onCancel = vi.fn();
		const { getByRole } = render(<UploadProgressPanel files={[{ name: "a", percent: 5, status: "active" }]} onCancel={onCancel} />);
		expect(getByRole("status")).toBeTruthy();
		fireEvent.click(getByRole("button", { name: t("common.undo") }));
		expect(onCancel).toHaveBeenCalledTimes(1);
	});
});

// Автоповтор при обрывах связи (2026-10-22): строка файла говорит, что происходит.
describe("загрузка ждёт повтора после обрыва связи", () => {
	test("пауза до повтора — секунды и номер попытки; нет сети — «продолжу, когда появится»", () => {
		const retry = uploadWaitingLabel({ state: "waiting", offline: false, delayMs: 4000, retries: 2, maxRetries: 6 });
		expect(retry).toBe(t("files.uploadRetrying", { s: 4, n: 2, max: 6 }));
		expect(retry).toContain("4");
		expect(uploadWaitingLabel({ state: "waiting", offline: true, delayMs: 4000, retries: 2, maxRetries: 6 })).toBe(t("files.uploadWaitingNetwork"));
	});

	test("строка ожидающего файла показывает эту надпись под именем, полоса остаётся", () => {
		const stage = uploadWaitingLabel({ state: "waiting", offline: true, delayMs: 0, retries: 1, maxRetries: 6 });
		const { container } = render(<UploadProgressPanel files={[{ name: "video.mp4", percent: 62, status: "active", stage }]} onCancel={() => {}} />);
		expect(container.querySelector(".upload-progress-table__stage").textContent).toBe(stage);
		expect(container.querySelector(".upload-progress-bar__fill").style.inlineSize).toBe("62%");
	});
});
