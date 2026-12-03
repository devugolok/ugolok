// Экран «Диагностика» (аудит 2026-10-21): список реле живой (раньше снимок при открытии мог
// навсегда показать «Реле не настроены»), сводный статус не врёт «на связи» при прерванном входе,
// весь текст переведён, кнопки отвечают тем, что делают, таймеры снимаются при закрытии.
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/preact";
import { signal } from "@preact/signals";

const h = vi.hoisted(() => ({ members: [], probes: [], machines: null, probeImpl: null }));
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
// Замер реле — та же проба, что у общего владельца проверок сервисов (endpoint-health.js).
// h.probeImpl — подмена ответа в отдельных тестах (зависание, отказ).
vi.mock("../../src/core/transport/endpoint-health.js", async (importOriginal) => ({
	...(await importOriginal()),
	probeRelay: vi.fn(async (url, opts) => {
		h.probes.push(url);
		return h.probeImpl ? h.probeImpl(url, opts) : { ok: true, ms: 120 };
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
import { getRelayMembers } from "../../src/ui/signals/transport.js";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { MEMBERS_REFRESH_MS, formatBytes } from "../../src/ui/signals/diagnostics.js";
import { startHealthRunner } from "../../src/ui/signals/service-health-core.js";

beforeEach(() => {
	h.members = [];
	h.probes = [];
	h.probeImpl = null;
	h.machines = { status: "online", relay: { state: "connected", history: [] }, login: { state: "ready", history: [] }, outbox: { state: "idle", history: [] } };
	connState.value = "disconnected";
	transportStatus.value = "offline";
	setLocale("en");
	sessionStorage.clear();
});

describe("Диагностика", () => {
	test("реле появляется, когда пул поднялся уже после открытия экрана, и замеряется само", async () => {
		render(<Diagnostics />);
		expect(screen.getByText(t("diagnostics.noRelays"))).toBeTruthy();
		h.members = [{ url: "wss://relay.example", read: true, write: true, state: "connected" }];
		await act(async () => {
			connState.value = "connected";
		});
		expect(await screen.findByText("wss://relay.example")).toBeTruthy();
		expect(screen.getByText(t("diagnostics.metrics.relays", { online: 1, total: 1 }))).toBeTruthy();
		await vi.waitFor(() => expect(h.probes).toEqual(["wss://relay.example"]));
	});

	test("сводный статус: прерванный вход виден и обновляется без перезахода на экран", async () => {
		transportStatus.value = "login-interrupted";
		render(<Diagnostics />);
		expect(screen.getByText(t("diagnostics.connStatus", { status: t("diagnostics.transport.login-interrupted") }))).toBeTruthy();
		await act(async () => {
			transportStatus.value = "online";
		});
		expect(screen.getByText(t("diagnostics.connStatus", { status: t("diagnostics.transport.online") }))).toBeTruthy();
	});

	test("английский интерфейс: на экране нет русского текста, панель доставки переведена", async () => {
		const { container } = render(<Diagnostics />);
		expect(screen.getByText(t("diagnostics.delivery.title"))).toBeTruthy();
		expect(screen.getByText(t("diagnostics.delivery.snapshot"))).toBeTruthy();
		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});
		for (const d of container.querySelectorAll("details")) d.open = true;
		expect(container.textContent).not.toMatch(/[А-Яа-яЁё]/);
	});

	test("кнопка записи звонков говорит, что сделает: «Начать» → «Остановить»", async () => {
		render(<Diagnostics />);
		const panel = screen.getByText(t("diagnostics.trace.title")).closest("section");
		const button = [...panel.querySelectorAll("button")].find((b) => b.textContent === t("diagnostics.trace.enable"));
		await act(async () => fireEvent.click(button));
		expect(button.textContent).toBe(t("diagnostics.trace.disable"));
		expect(panel.textContent).toContain(t("diagnostics.trace.recording"));
		await act(async () => fireEvent.click(button));
		expect(button.textContent).toBe(t("diagnostics.trace.enable"));
	});

	test("«Скопировать отчёт» подтверждает копирование и сообщает об ошибке", async () => {
		const writeText = vi.fn(async () => {});
		const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		render(<Diagnostics />);
		const button = screen.getByRole("button", { name: t("diagnostics.copyReport") });
		await act(async () => fireEvent.click(button));
		expect(button.textContent).toBe(t("diagnostics.copyReportDone"));
		expect(writeText.mock.calls[0][0]).toMatch(/transport online: relay=connected login=ready outbox=idle \(time UTC[+-]\d\d:\d\d\)/);
		writeText.mockRejectedValueOnce(new Error("denied"));
		await act(async () => fireEvent.click(button));
		expect(button.textContent).toBe(t("diagnostics.copyReportFailed"));
		if (original) Object.defineProperty(navigator, "clipboard", original);
		else delete navigator.clipboard;
	});

	test("после закрытия экрана пул больше не опрашивается (таймер снят)", async () => {
		vi.useFakeTimers();
		const { unmount } = render(<Diagnostics />);
		await act(async () => {
			vi.advanceTimersByTime(MEMBERS_REFRESH_MS * 2 + 10);
		});
		const before = getRelayMembers.mock.calls.length;
		expect(before).toBeGreaterThan(1);
		unmount();
		await act(async () => {
			vi.advanceTimersByTime(MEMBERS_REFRESH_MS * 5);
		});
		connState.value = "connected";
		expect(getRelayMembers.mock.calls.length).toBe(before);
	});

	test("единицы объёма — на языке интерфейса", () => {
		setLocale("en");
		expect(formatBytes(6.8 * 1024 * 1024)).toBe("6.8 MB");
		setLocale("ru");
		expect(formatBytes(10 * 1024 ** 3)).toBe("10.0 ГБ");
		setLocale("fr");
		expect(formatBytes(512)).toBe("512 o");
	});

	// Живой прогон 0.0.27 (прод): строка реле «нет ответа», кнопка навсегда «Замеряю…», хотя реле на связи.
	test("замер реле: пока идёт — «Замеряю…», не ответил — «нет ответа за 8 с», кнопка снова доступна", async () => {
		vi.useFakeTimers();
		h.members = [{ url: "wss://relay.example", read: true, write: true, state: "connected" }];
		connState.value = "connected";
		h.probeImpl = () => new Promise(() => {}); // проба зависла и сама не отвечает
		render(<Diagnostics />);
		expect(screen.getByText("wss://relay.example")).toBeTruthy();
		const row = screen.getByText("wss://relay.example").closest("tr");
		expect(row.textContent).toContain(t("diagnostics.probing"));
		expect(row.textContent).not.toContain(t("diagnostics.metrics.noAnswer"));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10_000); // 8 с пробы + запас жёсткого срока
		});
		expect(row.textContent).toContain(t("diagnostics.metrics.noAnswerWithin", { s: 8 }));
		const again = screen.getByRole("button", { name: t("diagnostics.probeAgain") });
		expect(again.disabled).toBe(false);

		// «Замерить снова» — реле ответило: число вместо «нет ответа»
		h.probeImpl = () => ({ ok: true, ms: 321 });
		await act(async () => {
			fireEvent.click(again);
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(row.textContent).toContain(t("diagnostics.metrics.ms", { n: 321 }));
		expect(screen.getByRole("button", { name: t("diagnostics.probeAgain") }).disabled).toBe(false);
	});

	// Решение пользователя 2026-10-22: фоновых проб relay нет; общий владелец (боковая панель)
	// замеряет relay только при открытии «Диагностики» и по «Замерить снова».
	test("relay общего владельца: замер при открытии экрана и по «Замерить снова», без таймера", async () => {
		vi.useFakeTimers();
		let ownerProbes = 0;
		const stop = startHealthRunner("relay", async () => ((ownerProbes += 1), { ok: true, ms: 50 }), null, { manual: true, observe: () => null }, { pollMs: 1000, observeMs: 1000 });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(ownerProbes).toBe(0);
		const view = render(<Diagnostics />);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(ownerProbes).toBe(1);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(120_000);
		});
		expect(ownerProbes).toBe(1);
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: t("diagnostics.probeAgain") }));
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(ownerProbes).toBe(2);
		view.unmount();
		stop();
		vi.useRealTimers();
	});
});
