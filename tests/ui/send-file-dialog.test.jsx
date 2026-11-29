// Диалог «Отправить» файл: галочки, подписи, очередь и закрытие.
import { describe, test, expect, beforeEach, vi } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/preact";
import { SendFileDialog } from "../../src/ui/screens/files/send-file-dialog.jsx";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { CONTACT_CAPTION_MAX } from "../../src/domain/files/send-file.js";

vi.mock("../../src/ui/signals/toasts.js", () => ({
	pushToast: vi.fn(),
}));

const attachment = {
	type: "file",
	manifestDigest: "ab".repeat(32),
	fileKey: "AAAA",
	mime: "application/pdf",
	size: 12,
	name: "a.pdf",
};

const ANNA = "a".repeat(64);
const BORIS = "b".repeat(64);

beforeEach(() => {
	setLocale("ru");
});

function renderDialog({ sendOne = vi.fn(async () => {}), onClose = vi.fn(), channels, contacts, ...rest } = {}) {
	const props = {
		fileName: "Отчёт.pdf",
		attachment,
		channels: channels ?? [
			{ id: "ch-news", name: "Новости" },
			{ id: "ch-photo", name: "Фото" },
		],
		channelsReady: true,
		contacts: contacts ?? [BORIS, ANNA],
		profiles: { [ANNA]: { name: "Анна" }, [BORIS]: { name: "Борис" } },
		sendOne,
		onClose,
		...rest,
	};
	render(<SendFileDialog {...props} />);
	return props;
}

const submit = () => screen.getByRole("button", { name: /Отправить \(|Повторить \(/ });

describe("диалог «Отправить» файл", () => {
	test("пока никто не выбран, отправка недоступна; подсказка отличает это от «Поделиться»", () => {
		renderDialog();
		expect(screen.getByRole("dialog", { name: t("files.sendDialogTitle", { name: "Отчёт.pdf" }) })).toBeTruthy();
		expect(screen.getByText(t("files.sendHint"))).toBeTruthy();
		expect(submit().disabled).toBe(true);
		expect(screen.getByRole("checkbox", { name: "Новости" })).toBeTruthy();
		expect(screen.getByRole("checkbox", { name: "Анна" })).toBeTruthy();
	});

	test("пустые секции так и говорят", () => {
		renderDialog({ channels: [], contacts: [] });
		expect(screen.getByText(t("files.sendNoChannels"))).toBeTruthy();
		expect(screen.getByText(t("files.sendNoContacts"))).toBeTruthy();
	});

	test("поиск прячет чужие строки; снятая галочка помнит подпись", () => {
		renderDialog();
		fireEvent.input(screen.getByRole("searchbox", { name: t("files.sendSearchLabel") }), { target: { value: "фот" } });
		expect(screen.queryByRole("checkbox", { name: "Новости" })).toBeNull();
		expect(screen.getByRole("checkbox", { name: "Фото" })).toBeTruthy();
		fireEvent.input(screen.getByRole("searchbox", { name: t("files.sendSearchLabel") }), { target: { value: "" } });
		fireEvent.click(screen.getByRole("checkbox", { name: "Фото" }));
		const field = screen.getByRole("textbox", { name: t("files.sendCaptionLabel") });
		fireEvent.input(field, { target: { value: "смотри" } });
		fireEvent.click(screen.getByRole("checkbox", { name: "Фото" }));
		expect(screen.queryByRole("textbox", { name: t("files.sendCaptionLabel") })).toBeNull();
		fireEvent.click(screen.getByRole("checkbox", { name: "Фото" }));
		expect(screen.getByRole("textbox", { name: t("files.sendCaptionLabel") }).value).toBe("смотри");
	});

	test("отправка идёт по очереди, каналы раньше контактов; повтор берёт только упавшее", async () => {
		const sendOne = vi.fn(async ({ id }) => {
			if (id === BORIS) throw new Error("нет сети");
		});
		const onClose = vi.fn();
		renderDialog({ sendOne, onClose });
		fireEvent.click(screen.getByRole("checkbox", { name: "Борис" }));
		fireEvent.click(screen.getByRole("checkbox", { name: "Новости" }));
		fireEvent.input(screen.getAllByRole("textbox", { name: t("files.sendCaptionLabel") })[0], { target: { value: "в канал" } });
		fireEvent.click(submit());
		await waitFor(() => expect(sendOne).toHaveBeenCalledTimes(2));
		expect(sendOne.mock.calls.map((call) => call[0].kind + ":" + call[0].id)).toEqual(["channel:ch-news", `contact:${BORIS}`]);
		expect(sendOne.mock.calls[0][0].caption).toBe("в канал");
		expect(screen.getByText(t("files.sendStatusSent"))).toBeTruthy();
		expect(screen.getByText(t("files.sendStatusError"))).toBeTruthy();
		expect(onClose).not.toHaveBeenCalled();
		sendOne.mockImplementation(async () => {});
		fireEvent.click(screen.getByRole("button", { name: /Повторить \(/ }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(sendOne).toHaveBeenCalledTimes(3);
		expect(sendOne.mock.calls[2][0].id).toBe(BORIS);
	});

	test("слишком длинная подпись не даёт отправить", () => {
		renderDialog();
		fireEvent.click(screen.getByRole("checkbox", { name: "Анна" }));
		fireEvent.input(screen.getByRole("textbox", { name: t("files.sendCaptionLabel") }), { target: { value: "я".repeat(CONTACT_CAPTION_MAX + 1) } });
		expect(screen.getByRole("alert").textContent).toContain("10");
		expect(submit().disabled).toBe(true);
	});

	test("пустое окно закрывается отменой, кликом мимо и Escape", () => {
		const onClose = vi.fn();
		renderDialog({ onClose });
		fireEvent.click(screen.getByRole("button", { name: t("common.cancel") }));
		expect(onClose).toHaveBeenCalledTimes(1);
		cleanup();
		onClose.mockClear();
		renderDialog({ onClose });
		fireEvent.click(screen.getByRole("dialog"));
		expect(onClose).toHaveBeenCalledTimes(1);
		cleanup();
		onClose.mockClear();
		renderDialog({ onClose });
		fireEvent.keyDown(window, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	test("клик мимо и Escape закрывают; пока отправка идёт — нет", async () => {
		let release;
		const sendOne = vi.fn(() => new Promise((resolve) => { release = resolve; }));
		const onClose = vi.fn();
		renderDialog({ sendOne, onClose });
		fireEvent.click(screen.getByRole("checkbox", { name: "Анна" }));
		fireEvent.click(submit());
		await waitFor(() => expect(sendOne).toHaveBeenCalled());
		fireEvent.click(screen.getByRole("dialog"));
		fireEvent.keyDown(window, { key: "Escape" });
		fireEvent.click(screen.getByRole("button", { name: t("common.cancel") }));
		expect(onClose).not.toHaveBeenCalled();
		release();
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});
});
