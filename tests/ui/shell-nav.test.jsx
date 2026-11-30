import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { render, waitFor } from "@testing-library/preact";
import * as channels from "../../src/domain/content/channel.js";
import { BottomNav, DesktopNav, MobileChrome, ShellReel } from "../../src/ui/components/shell-nav.jsx";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place } from "../../src/ui/signals/place.js";
import { incomingRequests, discoveryProfiles } from "../../src/ui/signals/contacts.js";
import { currentUser } from "../../src/ui/signals/auth.js";

describe("shell nav", () => {
	beforeEach(() => {
		setLocale("ru");
		place.value = { kind: "chat" };
		incomingRequests.value = [];
		discoveryProfiles.value = [];
		currentUser.value = null;
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("нижняя панель: четыре пункта, без второго «Ещё»", () => {
		const { container } = render(<BottomNav />);
		const text = container.textContent;
		expect(text).toContain(t("shell.navChats"));
		expect(text).toContain(t("nav.channels"));
		expect(text).toContain(t("nav.contacts"));
		expect(text).toContain(t("nav.files"));
		expect(text).not.toContain(t("shell.sectionMore"));
		expect(text).not.toContain(t("nav.journal"));
		expect(container.querySelectorAll(".bottom-nav__item").length).toBe(4);
	});

	test("бейдж заявок на контактах ведёт в section=requests", () => {
		incomingRequests.value = [{ id: "r1" }, { id: "r2" }];
		const { container } = render(<BottomNav />);
		const badge = container.querySelector(".bottom-nav__badge");
		expect(badge).toBeTruthy();
		expect(badge.textContent).toBe("2");
		badge.click();
		expect(place.value).toEqual({ kind: "people", section: "requests" });
	});

	test("десктопная колонка: подписки только если они есть", () => {
		const empty = render(<DesktopNav subscribed={[]} />);
		expect(empty.container.textContent).not.toContain(t("shell.subscriptionsGroupHeading"));
		empty.unmount();
		const withSubs = render(<DesktopNav subscribed={[{ id: "c1", name: "News" }]} />);
		expect(withSubs.container.textContent).toContain(t("shell.subscriptionsGroupHeading"));
		expect(withSubs.container.textContent).toContain(t("shell.discoverHeading"));
		expect(withSubs.container.textContent).not.toContain(t("nav.journal"));
	});

	test("профиль и полоса контактов не рисуются на чатах и файлах", () => {
		currentUser.value = { id: "u1", login: "me" };
		const props = { unreadJournalCount: 0, chromeHidden: false, searchOpen: false, setSearchOpen: () => {}, onOpenMenu: () => {} };
		place.value = { kind: "storage" };
		const files = render(<MobileChrome {...props} />);
		expect(files.container.querySelector(".shell-head")).toBeNull();
		expect(files.container.querySelector(".shell-reel")).toBeNull();
		files.unmount();
		place.value = { kind: "chat", id: "c1" };
		const chat = render(<MobileChrome {...props} />);
		expect(chat.container.querySelector(".shell-head")).toBeNull();
		expect(chat.container.querySelector(".shell-reel")).toBeNull();
	});

	test("на контактах есть профиль и нет полосы внутри оболочки", () => {
		currentUser.value = { id: "u1", login: "me" };
		place.value = { kind: "people" };
		const { container } = render(
			<MobileChrome unreadJournalCount={0} chromeHidden={false} searchOpen={false} setSearchOpen={() => {}} onOpenMenu={() => {}} />,
		);
		expect(container.querySelector(".shell-head")).toBeTruthy();
		expect(container.querySelector(".shell-reel")).toBeNull();
	});

	test("полоса контактов: живые числа у подписок и «Кто здесь», у «Ещё» числа нет", async () => {
		currentUser.value = { id: "u1", login: "me" };
		discoveryProfiles.value = [{ pubkey: "a" }, { pubkey: "b" }];
		vi.spyOn(channels, "listSubscribedChannels").mockResolvedValue([{ id: "c1" }, { id: "c2" }]);
		const { container } = render(<ShellReel onMore={() => {}} />);
		await waitFor(() => {
			expect(container.textContent).toContain(`${t("shell.subscriptionsGroupHeading")} (2)`);
		});
		const text = container.textContent;
		expect(text).toContain(`${t("shell.discoverHeading")} (2)`);
		expect(text).toContain(t("shell.sectionMore"));
		expect(text).not.toContain(`${t("shell.sectionMore")} (`);
	});
});
