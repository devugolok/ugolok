// NAY-127. После сопряжения «Свой сервер» списки релея и Blossom на той же
// вкладке «Сеть» показывают новые адреса. Вкладка не перемонтируется.
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/preact";
import Settings from "../../src/ui/screens/settings.jsx";
import { login, lock, currentUser, privKeySig, dbKeySig } from "../../src/ui/signals/auth.js";
import { setLocale } from "../../src/ui/signals/i18n.js";
import { place, DEFAULT_PLACE } from "../../src/ui/signals/place.js";
import { db } from "../../src/core/store/database.js";
import { DEFAULT_SETTINGS, loadUiSettings, saveUiSettings } from "../../src/domain/settings/ui-settings.js";
import { reconnectWithNewSettings } from "../../src/ui/signals/transport.js";

vi.mock("../../src/ui/signals/transport.js", async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		publish: vi.fn(async () => ({ ok: true })),
		reconnectWithNewSettings: vi.fn(async () => {}),
	};
});

const PRIV = new Uint8Array(32).fill(7);
const OFFICIAL_RELAY = "wss://relay.ugolok.tech";
const OFFICIAL_BLOSSOM = "https://blossom.ugolok.tech";
const ISLE_RELAY = "wss://relay.isle.example";
const ISLE_BLOSSOM = "https://files.isle.example";
const EXTRA_RELAY = "wss://extra.example";
const MARKER_RELAY = "wss://marker.example";
const TURN_URL = "turn:turn.isle.example:3478";
let confirmText = "";
const PAIRING = {
	host: "203.0.113.42",
	port: 8443,
	token: "deadbeef",
	fingerprint: "cafe0001",
	relay: ISLE_RELAY,
	blossom: ISLE_BLOSSOM,
};

function pairingCode(payload) {
	return btoa(JSON.stringify(payload));
}

function listRow(url) {
	const node = screen.getByText(url);
	const row = node.closest("li");
	expect(row).toBeTruthy();
	return row;
}

describe("NAY-127: списки Сети после сопряжения", () => {
	beforeEach(async () => {
		setLocale("ru");
		place.value = { kind: "settings", tab: "network" };
		vi.stubGlobal("confirm", (message) => {
			confirmText = String(message);
			return true;
		});
		vi.stubGlobal("fetch", async (url) => {
			if (String(url).includes("/status")) {
				return new Response(
					JSON.stringify({
						relay: ISLE_RELAY,
						blossom: `${ISLE_BLOSSOM}/`,
						turn: TURN_URL,
						services: [{ Service: "relay", State: "running" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("", { status: 404 });
		});
		if (!db.isOpen()) await db.open();
		login("ab".repeat(32), "tester", PRIV);
		await db.table("uiSettings").clear();
		await saveUiSettings(
			currentUser.value.id,
			privKeySig.value,
			dbKeySig.value,
			{
				...DEFAULT_SETTINGS,
				language: "ru",
				relayUrls: [{ url: OFFICIAL_RELAY, read: true, write: true }],
				blossomUrls: [OFFICIAL_BLOSSOM],
				activeBlossomUrl: OFFICIAL_BLOSSOM,
			},
			async () => ({ ok: true }),
		);
		reconnectWithNewSettings.mockClear();
	});

	afterEach(async () => {
		cleanup();
		lock();
		place.value = DEFAULT_PLACE;
		if (db.isOpen()) await db.table("uiSettings").clear();
	});

	test("сопряжение и отсоединение обновляют списки на той же вкладке", async () => {
		render(<Settings />);
		await screen.findByText(OFFICIAL_RELAY);
		const relayHeading = document.getElementById("srv-relay");
		const selfHeading = document.getElementById("selfhost-heading");
		const networkTab = screen.getByRole("tab", { name: "Сеть" });
		expect(networkTab.getAttribute("aria-selected")).toBe("true");
		expect(relayHeading.isConnected).toBe(true);

		const relayInput = screen.getAllByLabelText("Добавить сервер")[0];
		fireEvent.input(relayInput, { target: { value: EXTRA_RELAY } });
		fireEvent.submit(relayInput.closest("form"));
		await screen.findByText(EXTRA_RELAY);
		expect(document.getElementById("srv-relay")).toBe(relayHeading);

		fireEvent.input(screen.getByLabelText("Пейринг-код"), { target: { value: pairingCode(PAIRING) } });
		fireEvent.click(screen.getByRole("button", { name: "Подключиться" }));

		await screen.findByText(ISLE_RELAY);
		await screen.findByText(ISLE_BLOSSOM);
		const relayRow = listRow(ISLE_RELAY);
		const checks = [...relayRow.querySelectorAll('input[type="checkbox"]')];
		expect(checks.map((box) => box.checked)).toEqual([true, true]);
		expect(listRow(ISLE_BLOSSOM).textContent).toContain("активный");
		expect(listRow(OFFICIAL_BLOSSOM).textContent).not.toContain("активный");
		expect(listRow(OFFICIAL_RELAY)).toBeTruthy();
		expect(listRow(EXTRA_RELAY)).toBeTruthy();
		expect(screen.queryByText(TURN_URL)).toBeNull();
		expect(screen.getByText(/включён на чтение и запись/)).toBeTruthy();
		expect(document.getElementById("srv-relay")).toBe(relayHeading);
		expect(document.getElementById("selfhost-heading")).toBe(selfHeading);
		expect(screen.getByRole("tab", { name: "Сеть" }).getAttribute("aria-selected")).toBe("true");
		expect(reconnectWithNewSettings).toHaveBeenCalledTimes(1);

		const saved = await loadUiSettings(currentUser.value.id, dbKeySig.value);
		await saveUiSettings(
			currentUser.value.id,
			privKeySig.value,
			dbKeySig.value,
			{
				...saved,
				relayUrls: [...saved.relayUrls, { url: MARKER_RELAY, read: true, write: false }],
			},
			async () => ({ ok: true }),
		);
		expect(screen.queryByText(MARKER_RELAY)).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "Отсоединить" }));
		await screen.findByText(MARKER_RELAY);
		expect(screen.getByRole("button", { name: "Подключиться" })).toBeTruthy();
		expect(screen.queryByText(/Подключено:/)).toBeNull();
		expect(screen.queryByText(ISLE_RELAY)).toBeNull();
		expect(screen.queryByText(ISLE_BLOSSOM)).toBeNull();
		expect(listRow(OFFICIAL_BLOSSOM).textContent).toContain("активный");
		expect(listRow(OFFICIAL_RELAY)).toBeTruthy();
		expect(listRow(EXTRA_RELAY)).toBeTruthy();
		expect(screen.queryByText(TURN_URL)).toBeNull();
		expect(reconnectWithNewSettings).toHaveBeenCalledTimes(2);
		expect(confirmText).toContain("списков Сеть");
		expect(document.getElementById("srv-relay")).toBe(relayHeading);
		expect(document.getElementById("selfhost-heading")).toBe(selfHeading);
		expect(screen.getByRole("tab", { name: "Сеть" }).getAttribute("aria-selected")).toBe("true");
	});
});
