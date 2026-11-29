import { describe, test, expect, beforeEach } from "vitest";
import { render } from "@testing-library/preact";
import { BottomNav, DesktopNav } from "../../src/ui/components/shell-nav.jsx";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place } from "../../src/ui/signals/place.js";
import { incomingRequests } from "../../src/ui/signals/contacts.js";

describe("shell nav", () => {
	beforeEach(() => {
		setLocale("ru");
		place.value = { kind: "chat" };
		incomingRequests.value = [];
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
});
