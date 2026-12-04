import { describe, test, expect, beforeEach, vi } from "vitest";
import { render, waitFor } from "@testing-library/preact";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place } from "../../src/ui/signals/place.js";
import { currentUser } from "../../src/ui/signals/auth.js";
import { desktopShell } from "../../src/ui/signals/shell-layout.js";
import { discoveryProfiles } from "../../src/ui/signals/contacts.js";

vi.mock("../../src/domain/content/channel.js", () => ({
	createChannel: vi.fn(),
	listOwnedChannels: vi.fn(async () => []),
	listSubscribedChannels: vi.fn(async () => [{ id: "ch-andrey", name: "Для Андрея", updatedAt: 10 }]),
	listAvailableChannels: vi.fn(async () => []),
	subscribeToChannelAction: vi.fn(async () => ({ notified: true })),
	unsubscribeFromChannelAction: vi.fn(async () => ({ notified: true })),
	countSubscribersForChannels: vi.fn(async () => ({})),
	countChannelReaders: vi.fn(async () => 0),
	countChannelSubscribers: vi.fn(async () => 0),
	editChannel: vi.fn(),
	deleteChannel: vi.fn(),
}));

vi.mock("../../src/ui/signals/transport.js", () => ({
	ensureConnected: vi.fn(async () => {
		throw new Error("offline");
	}),
	publish: vi.fn(),
	refreshChannelContentSubscription: vi.fn(),
	fetchProfiles: vi.fn(async () => {}),
	fetchDiscoveryProfiles: vi.fn(async () => {}),
	refreshLiveDiscoverySubscription: vi.fn(),
}));

import Channels from "../../src/ui/screens/channels.jsx";
import Subscriptions from "../../src/ui/screens/subscriptions.jsx";
import Discovery from "../../src/ui/screens/discovery.jsx";

describe("NAY-137 полоса и подписки", () => {
	beforeEach(() => {
		setLocale("ru");
		currentUser.value = { id: "u1", login: "naysy" };
		discoveryProfiles.value = [{ pubkey: "a" }];
		place.value = { kind: "channels" };
		desktopShell.value = false;
	});

	test("на каналах есть полоса и подписанный канал открывается из списка", async () => {
		const { container } = render(<Channels />);
		await waitFor(() => {
			expect(container.textContent).toContain("Для Андрея");
			expect(container.textContent).toContain(`${t("shell.subscriptionsGroupHeading")} (1)`);
			expect(container.textContent).toContain(`${t("shell.discoverHeading")} (1)`);
		});
		const reel = container.querySelector(".shell-reel");
		expect(reel).toBeTruthy();
		const subsChip = [...reel.querySelectorAll("button")].find((el) => el.textContent.includes(t("shell.subscriptionsGroupHeading")));
		subsChip.click();
		expect(place.value).toEqual({ kind: "subscriptions" });

		place.value = { kind: "channels" };
		const card = [...container.querySelectorAll(".channel-card-link")].find((el) => el.textContent.includes("Для Андрея"));
		card.click();
		expect(place.value.kind).toBe("channel");
		expect(place.value.id).toBe("ch-andrey");
	});

	test("на десктопе список подписок есть, полоса не дублирует колонку", async () => {
		desktopShell.value = true;
		const { container } = render(<Channels />);
		await waitFor(() => {
			expect(container.textContent).toContain("Для Андрея");
		});
		expect(container.querySelector(".shell-reel")).toBeNull();
	});

	test("полоса остаётся на подписках и на «Кто здесь»", async () => {
		place.value = { kind: "subscriptions" };
		const subs = render(<Subscriptions />);
		await waitFor(() => {
			expect(subs.container.querySelector(".shell-reel")).toBeTruthy();
			expect(subs.container.textContent).toContain("Для Андрея");
		});
		subs.unmount();

		place.value = { kind: "discovery" };
		discoveryProfiles.value = [];
		const discovery = render(<Discovery />);
		expect(discovery.container.querySelector(".shell-reel")).toBeTruthy();
		expect(discovery.container.textContent).toContain(t("shell.sectionMore"));
	});
});
