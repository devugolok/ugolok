import { describe, test, expect, beforeEach } from "vitest";
import { render } from "@testing-library/preact";
import FavStar from "../../src/ui/components/fav-star.jsx";
import { currentUser } from "../../src/ui/signals/auth.js";
import { setLocale, t } from "../../src/ui/signals/i18n.js";

describe("звезда избранного", () => {
	beforeEach(() => {
		setLocale("ru");
		currentUser.value = { id: "aa", login: "ada" };
	});

	test("на строке чата звезда, не подпись в скобках", () => {
		const { container } = render(<FavStar kind="person" id="bb" name="Беа" />);
		expect(container.querySelector(".fav-toggle")).toBeTruthy();
		expect(container.querySelector(".fav-text")).toBeNull();
		expect(container.textContent).not.toContain(t("account.favAddChat"));
		expect(container.textContent).not.toContain("[");
	});
});
