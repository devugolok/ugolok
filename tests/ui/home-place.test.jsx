import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/preact";
import Settings from "../../src/ui/screens/settings.jsx";
import { login, lock } from "../../src/ui/signals/auth.js";
import { setLocale } from "../../src/ui/signals/i18n.js";
import { db } from "../../src/core/store/database.js";
import { getSessionHome, resetSessionHome } from "../../src/ui/signals/place.js";

describe("домашняя страница в настройках", () => {
	beforeEach(async () => {
		setLocale("ru");
		resetSessionHome();
		if (!db.isOpen()) await db.open();
		login("ab".repeat(32), "tester", new Uint8Array(32).fill(7));
	});

	afterEach(() => {
		cleanup();
		lock();
	});

	test("рядом с темой есть выбор, журнала в списке нет, смена становится корнем", async () => {
		const { container } = render(<Settings />);
		const home = await waitFor(() => {
			const node = [...container.querySelectorAll("select")].find((item) => [...item.options].some((option) => option.value === "channels"));
			expect(node).toBeTruthy();
			return node;
		});
		expect([...home.options].map((option) => option.value)).toEqual(["chat", "channels", "subscriptions", "storage", "discovery"]);
		expect([...home.options].map((option) => option.value)).not.toContain("journal");
		home.value = "discovery";
		home.dispatchEvent(new Event("input", { bubbles: true }));
		home.dispatchEvent(new Event("change", { bubbles: true }));
		await waitFor(() => {
			expect(getSessionHome()).toBe("discovery");
		});
	});
});
