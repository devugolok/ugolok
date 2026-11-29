// Стартовый экран, локальная база не открылась: несовместимая схема — только «стереть и начать заново»;
// иная причина (другая вкладка, ограничение хранилища) — сначала «Попробовать снова».
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/preact";

const listAccounts = vi.fn();
vi.mock("../../src/core/crypto/keystore.js", async (importOriginal) => ({ ...(await importOriginal()), listAccounts: (...a) => listAccounts(...a) }));

import Unlock from "../../src/ui/screens/unlock/index.jsx";
import { t } from "../../src/ui/signals/i18n.js";

beforeEach(() => {
	listAccounts.mockReset();
});

describe("стартовый экран: база не открылась", () => {
	test("несовместимая схема (UpgradeError): объяснение и сброс, без «Попробовать снова»", async () => {
		listAccounts.mockRejectedValue(Object.assign(new Error("schema"), { name: "UpgradeError" }));
		render(<Unlock />);
		expect((await screen.findByRole("alert")).textContent).toBe(t("unlock.dbError.message"));
		expect(screen.getByRole("button", { name: t("unlock.dbError.resetButton") })).toBeTruthy();
		expect(screen.queryByRole("button", { name: t("unlock.dbError.retryButton") })).toBeNull();
	});

	test("иная причина: «Попробовать снова» первым, сброс — тоже доступен", async () => {
		listAccounts.mockRejectedValue(new Error("blocked by another tab"));
		render(<Unlock />);
		expect((await screen.findByRole("alert")).textContent).toBe(t("unlock.dbError.messageOther"));
		const buttons = screen.getAllByRole("button").map((b) => b.textContent.trim());
		expect(buttons).toEqual([t("unlock.dbError.retryButton"), t("unlock.dbError.resetButton")]);
	});
});
