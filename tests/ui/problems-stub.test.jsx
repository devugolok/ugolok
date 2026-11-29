import { describe, test, expect, beforeEach } from "vitest";
import { render } from "@testing-library/preact";
import Problems from "../../src/ui/screens/problems.jsx";
import { setLocale, t } from "../../src/ui/signals/i18n.js";

describe("Problems stub", () => {
	beforeEach(() => setLocale("ru"));

	test("честная заглушка, не рабочая страница канала", () => {
		const { container } = render(<Problems />);
		expect(container.textContent).toContain(t("shell.navProblems"));
		expect(container.textContent).toContain(t("shell.problemsTitle"));
		expect(container.textContent).toContain(t("shell.problemsBody"));
		expect(container.textContent).not.toContain(t("placeholder.inDevelopment"));
	});
});
