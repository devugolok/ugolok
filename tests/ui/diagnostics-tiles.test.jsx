// Главный экран диагностики, вариант 3 (2026-10-21): плитки 2×2 / 4 в ряд, плитка «Сервисы»
// (relay/Blossom/TURN) вместо пустой «на сервере файлов», плитки «Связь»/«Сервисы» открывают
// журнал состояний с фильтром области, подсказка о сервере файлов — в «Хранилище».
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/preact";
import { signal } from "@preact/signals";

const h = vi.hoisted(() => ({ members: [], probes: [], machines: null }));
const connState = signal("disconnected");
const transportStatus = signal("offline");

vi.mock("../../src/ui/signals/transport.js", () => ({
	get connState() {
		return connState;
	},
	get transportStatus() {
		return transportStatus;
	},
	getRelayMembers: vi.fn(() => h.members),
	getTransportMachines: () => h.machines,
	publishToContact: vi.fn(),
	fetchDeviceKeyPackages: vi.fn(),
	refreshGroupMessageSubscription: vi.fn(),
}));
vi.mock("../../src/core/transport/relay-pool.js", async (importOriginal) => ({
	...(await importOriginal()),
	fetchFromRelay: vi.fn(async (url) => {
		h.probes.push(url);
		return [];
	}),
}));
// Воркер шифрования в happy-dom не поднять: проверка остаётся «проверка…», экрану это не мешает.
vi.mock("../../src/workers/crypto.worker.js?worker&inline", () => ({
	default: class {
		postMessage() {}
		addEventListener() {}
		removeEventListener() {}
		terminate() {}
	},
}));

import Diagnostics from "../../src/ui/screens/diagnostics.jsx";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { recordState, resetStateJournalForTests } from "../../src/core/diag/state-journal.js";
import { serviceHealth } from "../../src/ui/signals/service-health-core.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const H = (status, ms = null) => ({ status, ms, fails: 0 });

beforeEach(() => {
	h.members = [];
	h.probes = [];
	h.machines = { status: "online", relay: { state: "connected", history: [] }, login: { state: "ready", history: [] }, outbox: { state: "idle", history: [] } };
	connState.value = "disconnected";
	transportStatus.value = "offline";
	serviceHealth.value = { relay: H("ok", 120), blossom: H("bad"), turn: H("checking") };
	setLocale("en");
	sessionStorage.clear();
	resetStateJournalForTests();
});

const tile = (title) => screen.getByText(title, { selector: ".metric__title" }).closest(".metric");

describe("Главный экран диагностики: плитки", () => {
	test("четыре плитки: Связь, Сервисы (3 точки), Место, Внимание; пустой плитки «на сервере файлов» нет", () => {
		render(<Diagnostics />);
		const titles = [...document.querySelectorAll(".metric-grid .metric__title")].map((n) => n.textContent);
		expect(titles).toEqual(["titleLink", "titleServices", "titleDevice", "titleProblems"].map((k) => t(`diagnostics.metrics.${k}`)));
		const services = tile(t("diagnostics.metrics.titleServices"));
		expect(services.textContent).toContain(t("diagnostics.metrics.servicesOk", { ok: 1, total: 3 }));
		expect(services.textContent).toContain("Relay");
		expect(services.textContent).toContain("Blossom");
		expect(services.textContent).toContain("TURN");
		const dots = [...services.querySelectorAll(".metric__services .dot")].map((d) => d.className);
		expect(dots).toEqual(["dot dot--good", "dot dot--bad", "dot dot--muted"]);
		// Худший тон — у значения плитки.
		expect(services.querySelector(".metric__value .dot").className).toBe("dot dot--bad");
		expect(screen.queryByText("file server", { exact: false, selector: ".metric *" })).toBeNull();
	});

	test("подсказка о сервере файлов — строкой в «Хранилище»", () => {
		render(<Diagnostics />);
		const storage = screen.getByText(t("diagnostics.storageTitle")).closest("section");
		expect(storage.textContent).toContain(t("diagnostics.serverStorage"));
		expect(storage.textContent).toContain(t("diagnostics.serverStorageUnavailable"));
	});

	test("плитка «Сервисы» — кнопка: открывает журнал с фильтром «Сервисы»", async () => {
		recordState({ source: "health", subject: "blossom", from: "checking", to: "bad" });
		recordState({ source: "relay", from: "connecting", to: "connected", event: "POOL" });
		render(<Diagnostics />);
		const button = screen.getByRole("button", { name: new RegExp(t("diagnostics.metrics.titleServices")) });
		expect(button.getAttribute("title")).toBe(t("diagnostics.metrics.openJournalAria", { area: t("diagnostics.metrics.titleServices") }));
		await act(async () => fireEvent.click(button));
		expect(screen.getByRole("tab", { name: t("diagnostics.tabs.journal") }).getAttribute("aria-selected")).toBe("true");
		const pressed = screen.getByRole("group", { name: t("diagnostics.journal.filterAria") }).querySelector('[aria-pressed="true"]');
		expect(pressed.textContent).toBe(t("diagnostics.journal.source.health"));
		const items = screen.getByRole("list", { name: t("diagnostics.tabs.journal") }).querySelectorAll("li");
		expect(items.length).toBe(1);
		expect(items[0].textContent).toContain("Services · Blossom");
	});

	test("плитка «Связь» открывает журнал с фильтром «Итог»; вкладка вручную — снова «Все»", async () => {
		recordState({ source: "status", from: "connecting", to: "online" });
		recordState({ source: "login", from: "locked", to: "logging-in", event: "BEGIN" });
		render(<Diagnostics />);
		await act(async () => fireEvent.click(screen.getByRole("button", { name: new RegExp(t("diagnostics.metrics.titleLink")) })));
		const group = () => screen.getByRole("group", { name: t("diagnostics.journal.filterAria") });
		expect(group().querySelector('[aria-pressed="true"]').textContent).toBe(t("diagnostics.journal.source.status"));
		await act(async () => fireEvent.click(screen.getByRole("tab", { name: t("diagnostics.tabs.overview") })));
		await act(async () => fireEvent.click(screen.getByRole("tab", { name: t("diagnostics.tabs.journal") })));
		expect(group().querySelector('[aria-pressed="true"]').textContent).toBe(t("diagnostics.journal.all"));
		expect(screen.getByRole("list", { name: t("diagnostics.tabs.journal") }).querySelectorAll("li").length).toBe(2);
	});

	test("плитка «Сервисы» живая: сигнал общего владельца меняется — плитка тоже", async () => {
		render(<Diagnostics />);
		await act(async () => {
			serviceHealth.value = { relay: H("ok", 90), blossom: H("ok", 80), turn: H("ok", 70) };
		});
		const services = tile(t("diagnostics.metrics.titleServices"));
		expect(services.textContent).toContain(t("diagnostics.metrics.servicesOk", { ok: 3, total: 3 }));
		expect(services.querySelector(".metric__value .dot").className).toBe("dot dot--good");
	});

	test("русский: подписи плиток и «Реле» без «проверка реле»", () => {
		setLocale("ru");
		render(<Diagnostics />);
		const services = tile("Сервисы");
		expect(services.textContent).toContain("Реле");
		expect(services.textContent).not.toContain("проверка реле");
		expect(screen.getByText("Связь", { selector: ".metric__title" })).toBeTruthy();
		expect(screen.getByText("Журнал ›", { selector: ".metric--link:first-child .metric__more" })).toBeTruthy();
	});

	test("раскладка: 2 колонки по умолчанию, 4 — по ширине контейнера screen, без px", () => {
		const css = readFileSync(join(process.cwd(), "src/styles/screens/diagnostics.css"), "utf8");
		const block = css.slice(css.indexOf("/* ---- 4."), css.indexOf("/* ---- 5."));
		expect(block).toMatch(/\.metric-grid \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
		expect(block).toMatch(/@container screen \(min-width: 44rem\) \{\s*\.metric-grid \{\s*grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/);
		expect(block).not.toMatch(/\d+px/);
		expect(block).not.toMatch(/--step-/);
	});
});
