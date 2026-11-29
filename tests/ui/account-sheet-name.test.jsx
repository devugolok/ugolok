import { describe, test, expect, beforeEach, vi } from "vitest";
import { render, fireEvent } from "@testing-library/preact";
import AccountMenu from "../../src/ui/components/account-menu.jsx";
import { currentUser } from "../../src/ui/signals/auth.js";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place, goTo } from "../../src/ui/signals/place.js";

vi.mock("../../src/core/crypto/keystore.js", async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		getProfile: vi.fn(async () => ({ login: "ada", avatar: "", bio: "о себе", avatarUrl: "" })),
	};
});

describe("модалка аккаунта: ник и «(изменить)»", () => {
	beforeEach(() => {
		setLocale("ru");
		currentUser.value = { id: "a".repeat(64), login: "ada" };
		goTo({ kind: "chat" });
	});

	test("одна кнопка: подчёркнутый ник и подпись открывают тот же экран профиля", () => {
		const onClose = vi.fn();
		const { container } = render(<AccountMenu open themeMode="light" onClose={onClose} onToggleTheme={() => {}} />);
		const button = container.querySelector(".account-sheet__name");
		expect(button?.tagName).toBe("BUTTON");
		expect(container.querySelectorAll(".account-sheet__name")).toHaveLength(1);
		const login = button.querySelector(".account-sheet__login");
		const edit = button.querySelector(".account-sheet__edit");
		expect(login.textContent).toBe("ada");
		expect(edit.textContent).toBe(t("shell.editProfile"));
		expect(edit.textContent).toBe("(изменить)");
		fireEvent.click(button);
		expect(place.value).toEqual({ kind: "profile" });
		expect(onClose).toHaveBeenCalledOnce();
	});
});
