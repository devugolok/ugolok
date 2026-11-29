// Строка состояния на стартовом экране и лист «Состояние Уголка»: слова и иконка (не только цвет),
// замер — при открытии и по кнопке (без опроса), «Другой сервер…» — один адрес.
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/preact";
import { act } from "preact/test-utils";

const server = vi.hoisted(() => ({
	custom: null,
	fetchServerConfig: vi.fn(),
	applyServerConfig: vi.fn(),
	resetServerConfig: vi.fn(),
}));
vi.mock("../../src/domain/settings/server-config.js", () => ({
	fetchServerConfig: (...a) => server.fetchServerConfig(...a),
	applyServerConfig: (...a) => server.applyServerConfig(...a),
	resetServerConfig: () => server.resetServerConfig(),
	currentCustomServer: () => server.custom,
	defaultServerHost: () => "ugolok.tech",
}));
vi.mock("../../src/ui/signals/start-health.js", async (importOriginal) => ({
	...(await importOriginal()),
	measureStartHealth: vi.fn(async () => {}),
	cancelStartHealth: vi.fn(),
}));

const { default: StartStatus } = await import("../../src/ui/components/start-status.jsx");
const health = await import("../../src/ui/signals/start-health.js");
const { t } = await import("../../src/ui/signals/i18n.js");

const set = (relay, blossom, turn = { status: "later", ms: null }) => {
	health.startHealth.value = { relay, blossom, turn };
};
const ok = (ms) => ({ status: "ok", ms });
const click = (el) => act(async () => fireEvent.click(el));
const trigger = () => document.querySelector("button.status");

beforeEach(() => {
	vi.clearAllMocks();
	server.custom = null;
	set(ok(80), ok(120));
});

describe("строка состояния", () => {
	test("при открытии один раз замеряет, при закрытии отменяет; таймеров нет", async () => {
		const { unmount } = render(<StartStatus />);
		expect(health.measureStartHealth).toHaveBeenCalledTimes(1);
		unmount();
		expect(health.cancelStartHealth).toHaveBeenCalledTimes(1);
	});

	test.each([
		["всё хорошо", [ok(80), ok(120)], "good", "good"],
		["медленно", [{ status: "slow", ms: 900 }, ok(100)], "slow", "warn"],
		["нет файлов", [ok(80), { status: "bad", ms: null }], "files", "warn"],
		["нет связи", [{ status: "bad", ms: null }, ok(100)], "bad", "bad"],
		["идёт проверка", [{ status: "checking", ms: null }, { status: "checking", ms: null }], "checking", "checking"],
	])("%s: текст «%s» и тон", (_n, [relay, blossom], key, tone) => {
		set(relay, blossom);
		render(<StartStatus />);
		const b = trigger();
		expect(b.textContent).toContain(t(`unlock.start.status.${key}`));
		expect(b.className).toContain(`status--${tone}`);
		expect(b.getAttribute("aria-haspopup")).toBe("dialog");
		if (tone === "checking") expect(b.querySelector(".status__dot")).toBeTruthy();
		else expect(b.querySelector(".status__lead")).toBeTruthy();
	});

	test("звонки недоступны, когда TURN отвечает «плохо» после входа", () => {
		set(ok(80), ok(120), { status: "bad", ms: null });
		render(<StartStatus />);
		expect(trigger().textContent).toContain(t("unlock.start.status.calls"));
	});
});

describe("лист «Состояние Уголка»", () => {
	async function open() {
		render(<StartStatus />);
		await click(trigger());
		return screen.getByRole("dialog", { name: t("unlock.start.sheet.title") });
	}

	test("три строки с человеческими названиями, мс и «проверим после входа» для звонков", async () => {
		set(ok(80), { status: "slow", ms: 640 });
		const dlg = await open();
		const rows = within(dlg).getAllByRole("listitem");
		expect(rows).toHaveLength(3);
		expect(rows[0].textContent).toContain(t("unlock.start.sheet.messages"));
		expect(rows[0].textContent).toContain(t("unlock.start.sheet.okMs", { ms: "80" }));
		expect(rows[1].textContent).toContain(t("unlock.start.sheet.files"));
		expect(rows[1].textContent).toContain(t("unlock.start.sheet.slowMs", { ms: "640" }));
		expect(rows[2].textContent).toContain(t("unlock.start.sheet.calls"));
		expect(rows[2].textContent).toContain(t("unlock.start.sheet.later"));
		expect(within(dlg).getByText(t("unlock.start.sheet.server", { host: "ugolok.tech" }))).toBeTruthy();
		expect(trigger().getAttribute("aria-expanded")).toBe("true");
	});

	test("«Замерить снова» — один новый замер; пока идёт проверка кнопка выключена", async () => {
		const dlg = await open();
		health.measureStartHealth.mockClear();
		await click(within(dlg).getByRole("button", { name: t("unlock.start.sheet.remeasure") }));
		expect(health.measureStartHealth).toHaveBeenCalledTimes(1);
		await act(() => set({ status: "checking", ms: null }, ok(1)));
		expect(within(dlg).getByRole("button", { name: t("unlock.start.sheet.remeasure") }).disabled).toBe(true);
	});

	test("Escape закрывает лист и возвращает фокус на строку состояния", async () => {
		await open();
		await act(() => fireEvent.keyDown(document, { key: "Escape" }));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(document.activeElement).toBe(trigger());
	});

	test("«Другой сервер…»: один адрес → «Проверить адрес» → «Подключиться» применяет набор и замеряет заново", async () => {
		const found = { ok: true, origin: "https://chat.example.org", name: "Chat", config: {}, hasCalls: true };
		server.fetchServerConfig.mockResolvedValue(found);
		const dlg = await open();
		await click(within(dlg).getByRole("button", { name: t("unlock.start.sheet.otherServer") }));
		const field = within(dlg).getByLabelText(t("unlock.start.server.label"));
		expect(dlg.querySelectorAll("input")).toHaveLength(1);
		expect(within(dlg).queryByRole("button", { name: /ugolok\.tech/ })).toBeNull();

		await act(() => fireEvent.input(field, { target: { value: "chat.example.org" } }));
		await click(within(dlg).getByRole("button", { name: t("unlock.start.server.check") }));
		await within(dlg).findByText(t("unlock.start.server.foundCalls", { name: "Chat" }), { exact: false });
		expect(server.applyServerConfig).not.toHaveBeenCalled();

		health.measureStartHealth.mockClear();
		await click(within(dlg).getByRole("button", { name: t("unlock.start.server.connect") }));
		expect(server.applyServerConfig).toHaveBeenCalledWith(found);
		expect(health.measureStartHealth).toHaveBeenCalledTimes(1);
	});

	test("ошибка адреса объясняется словами; при выбранном чужом сервере есть «Сбросить на ugolok.tech»", async () => {
		server.fetchServerConfig.mockResolvedValue({ ok: false, error: "not-config" });
		server.custom = { origin: "https://chat.example.org" };
		const dlg = await open();
		await click(within(dlg).getByRole("button", { name: t("unlock.start.sheet.otherServer") }));
		await act(() => fireEvent.input(within(dlg).getByLabelText(t("unlock.start.server.label")), { target: { value: "example.org" } }));
		await click(within(dlg).getByRole("button", { name: t("unlock.start.server.check") }));
		expect((await within(dlg).findByRole("alert")).textContent).toBe(t("unlock.start.server.errNotConfig"));

		await click(within(dlg).getByRole("button", { name: t("unlock.start.server.reset", { host: "ugolok.tech" }) }));
		expect(server.resetServerConfig).toHaveBeenCalledTimes(1);
	});
});
