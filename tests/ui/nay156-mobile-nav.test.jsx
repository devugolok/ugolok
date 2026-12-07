// NAY-156. На мобиле нет верхней плашки профиля. Нижняя «Настройки» открывает
// раздел с содержимым модалки аккаунта, без окна. Журнал и глобальный поиск
// живут в этом разделе. Десктопная колонка, шапка и модалка не меняются.
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { cleanup, render, waitFor, fireEvent } from "@testing-library/preact";
import { BottomNav, DesktopNav, DesktopTopbar, MobileChrome, mobileSectionReel } from "../../src/ui/components/shell-nav.jsx";
import AccountMenu from "../../src/ui/components/account-menu.jsx";
import AccountHome from "../../src/ui/screens/account-home.jsx";
import Settings from "../../src/ui/screens/settings.jsx";
import { login, lock } from "../../src/ui/signals/auth.js";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place, DEFAULT_PLACE } from "../../src/ui/signals/place.js";
import { desktopShell } from "../../src/ui/signals/shell-layout.js";
import { journalEntries } from "../../src/ui/signals/journal.js";
import { db } from "../../src/core/store/database.js";

describe("NAY-156 мобильное меню", () => {
	beforeEach(() => {
		setLocale("ru");
		place.value = { kind: "chat" };
		desktopShell.value = false;
		journalEntries.value = [];
	});

	afterEach(() => {
		cleanup();
		lock();
		place.value = DEFAULT_PLACE;
		desktopShell.value = false;
		journalEntries.value = [];
	});

	test("«Настройки» подсвечены на разделе и на экране настроек, десктопную колонку не задевают", () => {
		place.value = { kind: "account" };
		const bottom = render(<BottomNav />);
		const items = [...bottom.container.querySelectorAll(".bottom-nav__item")];
		const settings = items.find((el) => el.textContent.includes(t("nav.settings")));
		const files = items.find((el) => el.textContent.includes(t("nav.files")));
		expect(settings.getAttribute("aria-current")).toBe("page");
		expect(files.getAttribute("aria-current")).toBeNull();
		bottom.unmount();

		place.value = { kind: "settings" };
		const onForm = render(<BottomNav />);
		const formItem = [...onForm.container.querySelectorAll(".bottom-nav__item")].find((el) => el.textContent.includes(t("nav.settings")));
		expect(formItem.getAttribute("aria-current")).toBe("page");
		formItem.click();
		expect(place.value).toEqual({ kind: "account" });
		onForm.unmount();

		const desk = render(<DesktopNav subscribed={[]} />);
		expect(desk.container.textContent).not.toContain(t("nav.settings"));
		expect([...desk.container.querySelectorAll(".nav-item")].some((el) => el.textContent.includes(t("nav.files")))).toBe(true);
	});

	test("открытый глобальный поиск — компактная строка, без аватара и колокольчика", () => {
		place.value = { kind: "people" };
		const { container } = render(<MobileChrome chromeHidden={false} searchOpen setSearchOpen={() => {}} />);
		expect(container.querySelector(".search-sheet")).toBeTruthy();
		expect(container.querySelector(".shell-head")).toBeNull();
		expect(container.querySelector(".avatar")).toBeNull();
		expect(container.textContent).not.toContain(t("nav.journal"));
	});

	test("десктопная шапка и модалка аккаунта по-прежнему на месте", async () => {
		login("cd".repeat(32), "naysy", new Uint8Array(32).fill(3));
		const top = render(<DesktopTopbar unreadJournalCount={1} onOpenMenu={() => {}} />);
		await waitFor(() => {
			expect(top.container.querySelector(".shell-head__me")).toBeTruthy();
		});
		expect(top.container.querySelector('[aria-label="' + t("nav.journal") + '"]')).toBeTruthy();
		expect(top.container.querySelector("input[type=search]")).toBeTruthy();
		top.unmount();

		const menu = render(<AccountMenu open themeMode="light" onClose={() => {}} onToggleTheme={() => {}} />);
		expect(menu.container.querySelector('[aria-modal="true"]')).toBeTruthy();
		expect(menu.container.querySelector(".account-sheet__name")).toBeTruthy();
		expect(menu.container.querySelector("input[type=search]")).toBeNull();
		expect(menu.container.textContent).not.toContain(t("nav.journal"));
	});

	test("раздел «Настройки» на мобиле — содержимое модалки без окна, пункты ведут в разделы", async () => {
		const id = "ab".repeat(32);
		login(id, "tester", new Uint8Array(32).fill(7));
		if (!db.isOpen()) await db.open();
		await db.table("keystore").put({ id, login: "tester", bio: "про себя", avatar: "" });
		journalEntries.value = [{ read: false }];
		const home = render(<AccountHome themeMode="light" onToggleTheme={() => {}} />);
		await waitFor(() => {
			expect(home.container.querySelector(".account-sheet__login").textContent).toBe("tester");
			expect(home.container.querySelector(".account-bio").textContent).toBe("про себя");
		});
		expect(home.container.querySelector("[aria-modal]")).toBeNull();
		expect(home.container.querySelector('[role="dialog"]')).toBeNull();
		expect(home.container.textContent).toContain(t("sidebarCard.menuSettings"));
		expect(home.container.textContent).toContain(t("sidebarCard.menuHelp"));
		expect(home.container.textContent).toContain(t("shell.logout"));

		const journal = [...home.container.querySelectorAll("button")].find((el) => el.textContent.includes(t("nav.journal")));
		expect(journal.querySelector(".badge").textContent).toBe("1");
		journal.click();
		expect(place.value).toEqual({ kind: "journal" });

		place.value = { kind: "account" };
		home.container.querySelector(".account-sheet__name").click();
		expect(place.value).toEqual({ kind: "profile" });

		place.value = { kind: "account" };
		const settingsItem = [...home.container.querySelectorAll("button")].find((el) => el.textContent.includes(t("sidebarCard.menuSettings")));
		settingsItem.click();
		expect(place.value).toEqual({ kind: "settings" });

		place.value = { kind: "account" };
		const input = home.container.querySelector("input[type=search]");
		fireEvent.keyDown(input, { key: "Enter" });
		expect(place.value.kind).not.toBe("search");
		fireEvent.input(input, { target: { value: "привет" } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(place.value).toEqual({ kind: "search", query: "привет" });
	});

	test("«Ещё» на мобиле открывает раздел, а не модалку", () => {
		login("ab".repeat(32), "tester", new Uint8Array(32).fill(7));
		desktopShell.value = false;
		const reel = render(mobileSectionReel());
		const more = [...reel.container.querySelectorAll("button")].find((el) => el.textContent.includes(t("shell.sectionMore")));
		more.click();
		expect(place.value).toEqual({ kind: "account" });
		expect(reel.container.querySelector("[aria-modal]")).toBeNull();
	});

	test("экран формы настроек не рисует плашку и не подменяет собой раздел", async () => {
		login("ab".repeat(32), "tester", new Uint8Array(32).fill(7));
		if (!db.isOpen()) await db.open();
		place.value = { kind: "settings", tab: "notifications" };
		desktopShell.value = false;
		const mobile = render(<Settings />);
		await waitFor(() => {
			expect(mobile.container.textContent).toContain(t("settings.tabs.notifications"));
		});
		expect(mobile.container.querySelector(".mobile-settings-access")).toBeNull();
		expect(mobile.container.querySelector(".account-sheet")).toBeNull();
		expect([...mobile.container.querySelectorAll("button")].some((el) => el.textContent.includes(t("nav.journal")))).toBe(false);
	});
});
