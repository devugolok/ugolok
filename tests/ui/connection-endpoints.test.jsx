// «Расширенно» в диагностике: замер при открытии и по «Замерить снова», без опроса по таймеру
// (решение пользователя 2026-10-22: фоновых проб relay нет).
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/preact";
import { act } from "preact/test-utils";

const probes = vi.hoisted(() => ({ relay: vi.fn(), blossom: vi.fn(), ice: vi.fn() }));
vi.mock("../../src/core/transport/endpoint-health.js", () => ({
	probeRelay: (...a) => probes.relay(...a),
	probeBlossom: (...a) => probes.blossom(...a),
	probeIce: (...a) => probes.ice(...a),
	withRetry: async (fn) => fn(),
}));
vi.mock("../../src/domain/settings/runtime-config.js", () => ({
	loadRuntimeConfig: async () => ({}),
	getRuntimeConfig: () => ({ relays: ["wss://r.example"], blossomServers: ["https://b.example"] }),
}));

const { default: ConnectionEndpoints } = await import("../../src/ui/components/connection-endpoints.jsx");
const { t } = await import("../../src/ui/signals/i18n.js");

beforeEach(() => {
	vi.useFakeTimers();
	sessionStorage.clear();
	probes.relay.mockReset().mockResolvedValue({ ok: true, ms: 40 });
	probes.blossom.mockReset().mockResolvedValue({ ok: true, ms: 60 });
	probes.ice.mockReset().mockResolvedValue({ ok: true, ms: 80 });
});
afterEach(() => vi.useRealTimers());

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(500); });

describe("ConnectionEndpoints", () => {
	test("замер при открытии — по разу на relay и Blossom; сколько ни жди, новых проб нет", async () => {
		render(<ConnectionEndpoints />);
		await settle();
		expect(probes.relay).toHaveBeenCalledTimes(1);
		expect(probes.blossom).toHaveBeenCalledTimes(1);
		await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
		expect(probes.relay).toHaveBeenCalledTimes(1);
		expect(probes.blossom).toHaveBeenCalledTimes(1);
	});

	test("«Замерить снова» — ещё один замер, не больше", async () => {
		render(<ConnectionEndpoints />);
		await settle();
		await act(async () => fireEvent.click(screen.getByRole("button", { name: t("unlock.main.connection.recheck") })));
		await settle();
		expect(probes.relay).toHaveBeenCalledTimes(2);
		expect(probes.blossom).toHaveBeenCalledTimes(2);
	});

	test("три поля адресов и сброс на умолчания остались", async () => {
		render(<ConnectionEndpoints />);
		await settle();
		expect(screen.getByLabelText(t("unlock.main.connection.relayLabel"))).toBeTruthy();
		expect(screen.getByLabelText(t("unlock.main.connection.blossomLabel"))).toBeTruthy();
		expect(screen.getByLabelText(t("unlock.main.connection.turnLabel"))).toBeTruthy();
		expect(screen.getByRole("button", { name: t("unlock.main.connection.resetDefaults") })).toBeTruthy();
		expect(document.querySelector("details")).toBeNull();
	});
});
