// NAY-163. Бейдж «Подписок» в десктопной колонке — непрочитанные события
// (посты, комментарии, сообщения), а не число подписанных каналов.
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/preact";
import { act } from "preact/test-utils";
import * as channels from "../../src/domain/content/channel.js";
import * as notifications from "../../src/ui/signals/notifications.js";
import { BottomNav, DesktopNav, ShellReel } from "../../src/ui/components/shell-nav.jsx";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place } from "../../src/ui/signals/place.js";
import { currentUser } from "../../src/ui/signals/auth.js";
import { discoveryProfiles } from "../../src/ui/signals/contacts.js";
import { unreadMessagesCount, unreadSubscribedChannelsCount } from "../../src/ui/signals/notifications.js";

function subsItem(container) {
	return [...container.querySelectorAll(".nav-item")].find((el) => el.textContent.includes(t("shell.subscriptionsGroupHeading")));
}

describe("NAY-163 бейдж подписок", () => {
	beforeEach(() => {
		setLocale("ru");
		place.value = { kind: "chat" };
		currentUser.value = { id: "u1", login: "me" };
		discoveryProfiles.value = [];
		unreadMessagesCount.value = 0;
		unreadSubscribedChannelsCount.value = 0;
	});

	afterEach(() => {
		cleanup();
		unreadMessagesCount.value = 0;
		unreadSubscribedChannelsCount.value = 0;
		vi.restoreAllMocks();
	});

	test("одна подписка без непрочитанного — пункта нет бейджа", () => {
		const { container } = render(<DesktopNav subscribed={[{ id: "c1", name: "Для Андрея" }]} />);
		const item = subsItem(container);
		expect(item).toBeTruthy();
		expect(item.querySelector(".badge")).toBeNull();
	});

	test("бейдж — непрочитанные события, не длина списка подписок", async () => {
		unreadSubscribedChannelsCount.value = 4;
		const { container } = render(<DesktopNav subscribed={[{ id: "c1", name: "Для Андрея" }]} />);
		const item = subsItem(container);
		expect(item.querySelector(".badge").textContent).toBe("4");
		await act(() => {
			unreadSubscribedChannelsCount.value = 0;
		});
		expect(item.querySelector(".badge")).toBeNull();
	});

	test("на мобиле у «Подписок» нет badge: в скобках число каналов", async () => {
		vi.spyOn(channels, "listSubscribedChannels").mockResolvedValue([{ id: "c1" }]);
		unreadSubscribedChannelsCount.value = 7;
		const { container } = render(<ShellReel onMore={() => {}} />);
		await waitFor(() => {
			expect(container.textContent).toContain(`${t("shell.subscriptionsGroupHeading")} (1)`);
		});
		expect(container.querySelector(".badge")).toBeNull();
		expect(container.textContent).not.toContain(`${t("shell.subscriptionsGroupHeading")} (7)`);
	});

	test("нижняя панель не рисует пункт «Подписки»", () => {
		const { container } = render(<BottomNav />);
		expect(container.textContent).not.toContain(t("shell.subscriptionsGroupHeading"));
	});

	test("полоса подписок перечитывает непрочитанное каналов, не только чатов", async () => {
		vi.spyOn(channels, "listSubscribedChannels").mockResolvedValue([{ id: "c1" }]);
		const refreshChannels = vi.spyOn(notifications, "refreshUnreadChannelsCount").mockResolvedValue();
		render(<ShellReel onMore={() => {}} />);
		await waitFor(() => {
			expect(refreshChannels).toHaveBeenCalled();
		});
	});
});
