// Вкладка «Журнал состояний» экрана диагностики (вариант C, 2026-10-21): общая лента переходов,
// шапка «Сейчас», фильтр по автомату, живое обновление, отписка при закрытии, запись в отчёте.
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
import { recordState, resetStateJournalForTests, stateJournalListenerCount } from "../../src/core/diag/state-journal.js";

beforeEach(() => {
	h.members = [];
	h.probes = [];
	h.machines = { status: "online", relay: { state: "connected", history: [] }, login: { state: "ready", history: [] }, outbox: { state: "idle", history: [] } };
	connState.value = "disconnected";
	transportStatus.value = "offline";
	setLocale("en");
	sessionStorage.clear();
	resetStateJournalForTests();
});

async function openJournal() {
	const view = render(<Diagnostics />);
	await act(async () => fireEvent.click(screen.getByRole("tab", { name: t("diagnostics.tabs.journal") })));
	return view;
}
const feed = () => screen.getByRole("list", { name: t("diagnostics.tabs.journal") });

describe("Журнал состояний", () => {
	test("вкладка: пустой журнал объясняет, что будет; «Обзор» скрыт", async () => {
		await openJournal();
		expect(screen.getByText(t("diagnostics.journal.empty"))).toBeTruthy();
		expect(screen.queryByText(t("diagnostics.connectionTitle"))).toBeNull();
		expect(screen.getByRole("tab", { name: t("diagnostics.tabs.journal") }).getAttribute("aria-selected")).toBe("true");
	});

	test("лента: новые сверху, понятные подписи и объяснения, новая запись появляется сама", async () => {
		recordState({ source: "relay", from: "connecting", to: "connected", event: "POOL", at: Date.now() - 2000 });
		recordState({ source: "relay", from: "connected", to: "reconnecting", event: "POOL", detail: { code: 1006 }, at: Date.now() - 1000 });
		await openJournal();
		const items = feed().querySelectorAll("li");
		expect(items.length).toBe(2);
		expect(items[0].textContent).toContain(`${t("diagnostics.journal.source.relay")}: ${t("diagnostics.journal.state.relay.connected")} → ${t("diagnostics.journal.state.relay.reconnecting")}`);
		expect(items[0].textContent).toContain("socket closed (1006: dropped without close — network)");
		expect(screen.getByText(new RegExp(`^${t("diagnostics.journal.entries.other", { count: 2 })}`))).toBeTruthy();
		await act(async () => {
			recordState({ source: "health", subject: "blossom", from: "checking", to: "ok", detail: { ms: 120 } });
		});
		const first = feed().querySelector("li");
		expect(first.textContent).toContain(`${t("diagnostics.journal.source.health")} · Blossom`);
		expect(first.textContent).toContain(t("diagnostics.journal.why.health.ok", { ms: 120 }));
	});

	test("фильтр по автомату и шапка «Сейчас» (сервисы, собеседники «Быстрой связи»)", async () => {
		transportStatus.value = "login-interrupted";
		h.machines = { status: "login-interrupted", relay: { state: "connected", history: [] }, login: { state: "login-interrupted", history: [] }, outbox: { state: "idle", history: [] } };
		recordState({ source: "login", from: "logging-in", to: "login-interrupted", event: "FAILED" });
		recordState({ source: "quick", subject: "ab".repeat(32), from: "opening", to: "live", event: "TICK" });
		recordState({ source: "health", subject: "turn", from: "checking", to: "bad" });
		await openJournal();
		const now = screen.getByRole("region", { name: t("diagnostics.journal.now") });
		expect(now.textContent).toContain(t("diagnostics.transport.login-interrupted"));
		expect(now.textContent).toContain(t("diagnostics.journal.state.login.login-interrupted"));
		expect(now.textContent).toContain(t("diagnostics.journal.peers.one", { count: 1 }));
		expect(now.querySelector('[title="' + t("diagnostics.journal.state.health.bad") + '"]').textContent).toContain("TURN");

		const loginChip = screen.getByRole("button", { name: t("diagnostics.journal.source.login") });
		await act(async () => fireEvent.click(loginChip));
		expect(loginChip.getAttribute("aria-pressed")).toBe("true");
		expect(feed().querySelectorAll("li").length).toBe(1);
		expect(feed().textContent).toContain(t("diagnostics.journal.why.login.failed"));
		await act(async () => fireEvent.click(screen.getByRole("button", { name: t("shell.quickConnect") })));
		expect(feed().textContent).toContain(t("diagnostics.journal.why.quick.live"));
		await act(async () => fireEvent.click(screen.getByRole("button", { name: t("diagnostics.journal.all") })));
		expect(feed().querySelectorAll("li").length).toBe(3);
	});

	test("русский интерфейс: правильная форма числа и ни одной английской подписи", async () => {
		setLocale("ru");
		for (let i = 0; i < 5; i++) recordState({ source: "outbox", from: i % 2 ? "sending" : "idle", to: i % 2 ? "idle" : "sending", event: i % 2 ? "DONE" : "DRAIN" });
		render(<Diagnostics />);
		await act(async () => fireEvent.click(screen.getByRole("tab", { name: t("diagnostics.tabs.journal") })));
		expect(screen.getByText(/^5 переходов/)).toBeTruthy();
		expect(feed().textContent).toContain("Очередь: пусто → отправляем");
		expect(feed().textContent).toContain("проход очереди завершён");
	});

	test("закрытие экрана снимает подписку на журнал", async () => {
		const { unmount } = await openJournal();
		expect(stateJournalListenerCount()).toBe(1);
		unmount();
		expect(stateJournalListenerCount()).toBe(0);
	});

	test("«Скопировать отчёт» с вкладки журнала включает ленту", async () => {
		const writeText = vi.fn(async () => {});
		const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		recordState({ source: "relay", from: "connected", to: "reconnecting", event: "POOL", detail: { code: 1006 } });
		await openJournal();
		const button = screen.getByRole("button", { name: t("diagnostics.copyReport") });
		await act(async () => fireEvent.click(button));
		expect(button.textContent).toBe(t("diagnostics.copyReportDone"));
		const report = writeText.mock.calls[0][0];
		expect(report).toMatch(/state journal \(1, time UTC[+-]\d\d:\d\d\)/);
		expect(report).toMatch(/\d\d:\d\d:\d\d\.\d{3} relay connected → reconnecting \(POOL\) — socket closed \(1006/);
		if (original) Object.defineProperty(navigator, "clipboard", original);
		else delete navigator.clipboard;
	});
});
