// «Диагностика» → «Конфигурация»: источник, версия, срок, подсказка про часы, кнопка «Обновить».
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/preact";
import { ConfigSource, configReportLines, configStatusKey } from "../../src/ui/screens/diagnostics-config.jsx";
import { setLocale, t } from "../../src/ui/signals/i18n.js";

const meta = (over = {}) => ({
	signed: true, mode: "transitional", source: "origin", status: "ok", seq: 7, kid: "ab12cd34",
	issuedAt: 1_790_000_000, expiresAt: 1_795_000_000, attempts: [], ...over,
});
const state = (m, extra = {}) => ({ meta: m, refreshing: false, refresh: vi.fn(), ...extra });

describe("ConfigSource", () => {
	beforeEach(() => setLocale("ru"));

	test("подписанный слой выключен — блок не рисуется", () => {
		const { container } = render(<ConfigSource state={state({ signed: false, source: "flat", status: "ok" })} />);
		expect(container.textContent).toBe("");
	});

	test("проверенная подпись: источник, версия, ключ, кнопка", () => {
		const s = state(meta());
		const { container } = render(<ConfigSource state={s} />);
		expect(container.textContent).toContain(t("diagnostics.config.status.ok"));
		expect(container.textContent).toContain(t("diagnostics.config.source.origin"));
		expect(container.textContent).toContain("ab12cd34");
		expect(container.textContent).toContain("7");
		fireEvent.click(screen.getByText(t("diagnostics.config.refresh")));
		expect(s.refresh).toHaveBeenCalledOnce();
	});

	test("зеркало показывает хост; сохранённая копия при ошибке — статус «не удалось обновить»", () => {
		const a = render(<ConfigSource state={state(meta({ source: "mirror", host: "mirror.example" }))} />);
		expect(a.container.textContent).toContain("mirror.example");
		a.unmount();
		const b = render(<ConfigSource state={state(meta({ source: "cache", status: "error" }))} />);
		expect(b.container.textContent).toContain(t("diagnostics.config.status.error"));
		expect(b.container.textContent).toContain(t("diagnostics.config.source.cache"));
	});

	test("плоский файл — «без подписи»; просроченная в льготном периоде — предупреждение", () => {
		expect(configStatusKey(meta({ source: "flat" }))).toBe("unsigned");
		expect(configStatusKey(meta({ status: "stale" }))).toBe("stale");
		expect(configStatusKey(meta({ source: "none", status: "none" }))).toBe("none");
	});

	test("подсказка про часы — только при большом расхождении; пометка про перезапуск", () => {
		const a = render(<ConfigSource state={state(meta({ clockSkewMs: 3_600_000, pendingRestart: true }))} />);
		expect(a.container.textContent).toContain(t("diagnostics.config.clockHint"));
		expect(a.container.textContent).toContain(t("diagnostics.config.restartNote"));
		a.unmount();
		const b = render(<ConfigSource state={state(meta({ clockSkewMs: 20_000 }))} />);
		expect(b.container.textContent).not.toContain(t("diagnostics.config.clockHint"));
	});

	test("во время обновления кнопка заблокирована", () => {
		render(<ConfigSource state={state(meta(), { refreshing: true })} />);
		expect(screen.getByText(t("diagnostics.config.refreshing")).closest("button").disabled).toBe(true);
	});

	test("отчёт: одна строка про config + попытки, без секретов", () => {
		const lines = configReportLines(meta({ attempts: [{ host: "ugolok.tech", reason: "timeout" }] }));
		expect(lines[0]).toMatch(/^config: mode transitional, source origin/);
		expect(lines[1]).toContain("ugolok.tech: timeout");
		expect(configReportLines({ signed: false })).toEqual([]);
	});
});
