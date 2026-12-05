import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { render, waitFor } from "@testing-library/preact";
import * as channels from "../../src/domain/content/channel.js";

vi.mock("../../src/core/crypto/keystore.js", () => ({
	getProfile: vi.fn(async () => ({ login: "naysy", bio: "про себя", avatar: "" })),
}));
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

	test("нижняя панель: пять пунктов, заявки отдельно от контактов", () => {
		const { container } = render(<BottomNav />);
		const text = container.textContent;
		expect(text).toContain(t("shell.navChats"));
		expect(text).toContain(t("nav.channels"));
		expect(text).toContain(t("nav.contacts"));
		expect(text).toContain(t("shell.navRequests"));
		expect(text).toContain(t("nav.files"));
		expect(text).not.toContain(t("shell.sectionMore"));
		expect(text).not.toContain(t("nav.journal"));
		expect(container.querySelectorAll(".bottom-nav__item").length).toBe(5);
		expect(container.querySelector(".bottom-nav__badge")).toBeNull();
	});

	test("пункт «Заявки» в нижней панели ведёт в section=requests и показывает счётчик", () => {
		incomingRequests.value = [{ id: "r1" }, { id: "r2" }];
		const { container } = render(<BottomNav />);
		const item = [...container.querySelectorAll(".bottom-nav__item")].find((el) => el.textContent.includes(t("shell.navRequests")));
		expect(item).toBeTruthy();
		expect(item.querySelector(".bottom-nav__badge").textContent).toBe("2");
		item.click();
		expect(place.value).toEqual({ kind: "people", section: "requests" });
	});

	test("на экране заявок подсвечен пункт «Заявки», а не «Контакты»", () => {
		place.value = { kind: "people", section: "requests" };
		const bottom = render(<BottomNav />);
		const bottomItems = [...bottom.container.querySelectorAll(".bottom-nav__item")];
		const bottomRequests = bottomItems.find((el) => el.textContent.includes(t("shell.navRequests")));
		const bottomContacts = bottomItems.find((el) => el.textContent.includes(t("nav.contacts")) && !el.textContent.includes(t("shell.navRequests")));
		expect(bottomRequests.getAttribute("aria-current")).toBe("page");
		expect(bottomContacts.getAttribute("aria-current")).toBeNull();
		bottom.unmount();

		const desk = render(<DesktopNav subscribed={[]} />);
		const deskItems = [...desk.container.querySelectorAll(".nav-item")];
		const deskRequests = deskItems.find((el) => el.textContent.includes(t("shell.navRequests")));
		const deskContacts = deskItems.find((el) => el.textContent.includes(t("nav.contacts")));
		expect(deskRequests.getAttribute("aria-current")).toBe("page");
		expect(deskContacts.getAttribute("aria-current")).toBeNull();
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

	test("десктопная колонка: «Заявки» — отдельный пункт, даже без входящих", () => {
		const { container } = render(<DesktopNav subscribed={[]} />);
		const item = [...container.querySelectorAll(".nav-item")].find((el) => el.textContent.includes(t("shell.navRequests")));
		expect(item).toBeTruthy();
		expect(item.querySelector(".badge")).toBeNull();
		item.click();
		expect(place.value).toEqual({ kind: "people", section: "requests" });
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

	test("на подписках нижняя панель подсвечивает «Каналы»", () => {
		place.value = { kind: "subscriptions" };
		const { container } = render(<BottomNav />);
		const items = [...container.querySelectorAll(".bottom-nav__item")];
		const channels = items.find((el) => el.textContent.includes(t("nav.channels")));
		const contacts = items.find((el) => el.textContent.includes(t("nav.contacts")) && !el.textContent.includes(t("shell.navRequests")));
		expect(channels.getAttribute("aria-current")).toBe("page");
		expect(contacts.getAttribute("aria-current")).toBeNull();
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

	test("на списке каналов есть плашка профиля с ником и био, внутри канала её нет", async () => {
		currentUser.value = { id: "u1", login: "me" };
		const props = { unreadJournalCount: 0, chromeHidden: false, searchOpen: false, setSearchOpen: () => {}, onOpenMenu: () => {} };
		place.value = { kind: "channels" };
		const list = render(<MobileChrome {...props} />);
		await waitFor(() => {
			expect(list.container.querySelector(".shell-head__name").textContent).toBe("naysy");
			expect(list.container.querySelector(".shell-head__bio").textContent).toBe("про себя");
		});
		list.unmount();
		place.value = { kind: "channel", id: "ch1" };
		const detail = render(<MobileChrome {...props} />);
		expect(detail.container.querySelector(".shell-head")).toBeNull();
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
