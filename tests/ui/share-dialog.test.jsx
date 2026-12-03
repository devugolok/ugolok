// Диалог «Поделиться» папкой (screens/files/share-dialog.jsx): что видит человек и что он может нажать.
import { describe, test, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/preact";
import { useState } from "preact/hooks";
import ShareDialog from "../../src/ui/screens/files/share-dialog.jsx";
import { contacts, profiles } from "../../src/ui/signals/contacts.js";
import { t } from "../../src/ui/signals/i18n.js";

const ANNA = "a".repeat(64);
const BORIS = "b".repeat(64);
const NONAME = "c0ffee".repeat(10) + "abcd";

beforeEach(() => {
	contacts.value = [ANNA, BORIS, NONAME];
	profiles.value = { [ANNA]: { name: "Anna" }, [BORIS]: { name: "Boris" } };
});

// Как в «Файлах»: выбор хранит родитель, диалог только показывает и сообщает о нажатиях.
function Host({ existing, onSubmit = () => {}, onCancel = () => {}, ...rest }) {
	const [selected, setSelected] = useState(() => new Set());
	const toggle = (pk) =>
		setSelected((prev) => {
			const next = new Set(prev);
			next.has(pk) ? next.delete(pk) : next.add(pk);
			return next;
		});
	return <ShareDialog folderName="Photos" busy={false} progress={null} error="" selected={selected} existing={existing} onToggle={toggle} onSubmit={() => onSubmit([...selected])} onCancel={onCancel} {...rest} />;
}

const shareButton = () => screen.getByRole("button", { name: t("files.shareButton") });

describe("диалог «Поделиться»", () => {
	test("заголовок называет папку; контакты по имени, без имени — начало ключа", () => {
		render(<Host />);
		expect(screen.getByRole("dialog", { name: t("files.shareDialogTitle", { name: "Photos" }) })).toBeTruthy();
		expect(screen.getByLabelText("Anna")).toBeTruthy();
		expect(screen.getByLabelText("Boris")).toBeTruthy();
		expect(screen.getByLabelText(NONAME.slice(0, 16))).toBeTruthy();
	});

	test("пока никто не выбран, «Поделиться» недоступна; выбрали — отправляются именно выбранные", () => {
		const onSubmit = vi.fn();
		render(<Host onSubmit={onSubmit} />);
		expect(shareButton().disabled).toBe(true);
		fireEvent.click(screen.getByLabelText("Boris"));
		fireEvent.click(screen.getByLabelText("Anna"));
		fireEvent.click(screen.getByLabelText("Boris"));
		expect(shareButton().disabled).toBe(false);
		fireEvent.click(shareButton());
		expect(onSubmit).toHaveBeenCalledWith([ANNA]);
	});

	test("у кого доступ уже есть — отмечен и заблокирован", () => {
		render(<Host existing={new Set([BORIS])} />);
		const boris = screen.getByLabelText("Boris");
		expect(boris.checked).toBe(true);
		expect(boris.disabled).toBe(true);
		expect(screen.getByLabelText("Anna").checked).toBe(false);
	});

	test("во время отправки — ход копирования, кнопка «Загрузка…» недоступна; ошибка — как alert", () => {
		render(<Host busy={true} error="Relay refused" selected={new Set([ANNA])} />);
		expect(screen.getByRole("status")).toBeTruthy();
		const busyButton = screen.getByRole("button", { name: t("files.uploading") });
		expect(busyButton.disabled).toBe(true);
		expect(screen.getByRole("alert").textContent).toBe("Relay refused");
	});

	test("нет контактов — так и сказано", () => {
		contacts.value = [];
		render(<Host />);
		expect(screen.getByText(t("contacts.noContactsAtAll"))).toBeTruthy();
	});

	test("щелчок по фону и «Отмена» закрывают, щелчок внутри карточки — нет", () => {
		const onCancel = vi.fn();
		render(<Host onCancel={onCancel} />);
		fireEvent.click(screen.getByText(t("files.shareDialogHint")));
		expect(onCancel).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("dialog"));
		expect(onCancel).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole("button", { name: t("common.cancel") }));
		expect(onCancel).toHaveBeenCalledTimes(2);
	});
});
