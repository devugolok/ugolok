// «Диагностика» → «Связь»: блок запасных адресов relay и пометка в боковой панели.
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/preact";

vi.mock("../../src/ui/signals/transport.js", () => ({
	getRelayMembers: vi.fn(() => []),
	connState: { subscribe: () => () => {}, value: "disconnected" },
}));

import { RelayRoutes, routeReportLines } from "../../src/ui/screens/diagnostics-routes.jsx";
import ServicesStatusPanel from "../../src/ui/components/services-status-panel.jsx";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { serviceHealth } from "../../src/ui/signals/service-health-core.js";
import { endpointRegistry, setCandidateSource } from "../../src/core/transport/endpoint-candidates.js";

const P = "wss://relay.example.test";
const B = "wss://relay.example.test:8443";

function route(over = {}) {
	return {
		canonical: P,
		via: B,
		onBackup: true,
		candidates: [
			{ url: P, primary: true, current: false, state: "cooldown", fails: 2, lastReason: "timeout" },
			{ url: B, primary: false, current: true, state: "active", fails: 0, lastReason: "" },
		],
		...over,
	};
}

describe("RelayRoutes", () => {
	beforeEach(() => setLocale("ru"));

	test("без запасных адресов блок не рисуется", () => {
		const { container } = render(<RelayRoutes state={{ routes: [], results: {} }} />);
		expect(container.textContent).toBe("");
	});

	test("на запасном адресе: подпись, роли и состояния адресов, две кнопки", () => {
		const checkAll = vi.fn();
		const forget = vi.fn();
		const { container } = render(<RelayRoutes state={{ routes: [route()], results: {}, checking: false, checkAll, forget }} />);
		expect(container.textContent).toContain(t("diagnostics.routes.viaBackup"));
		expect(container.textContent).toContain(t("diagnostics.routes.state.cooldown"));
		expect(container.textContent).toContain(t("diagnostics.routes.state.active"));
		fireEvent.click(screen.getByText(t("diagnostics.routes.checkAll")));
		fireEvent.click(screen.getByText(t("diagnostics.routes.resetMemory")));
		expect(checkAll).toHaveBeenCalledOnce();
		expect(forget).toHaveBeenCalledOnce();
	});

	test("результат «проверить все» заменяет состояние адреса", () => {
		const { container } = render(<RelayRoutes state={{ routes: [route()], results: { [P]: "ok", [B]: "fail" }, checking: false, checkAll() {}, forget() {} }} />);
		expect(container.textContent).toContain(t("diagnostics.routes.state.ok"));
		expect(container.textContent).toContain(t("diagnostics.routes.noReply"));
	});

	test("строки отчёта содержат адреса и состояния", () => {
		const lines = routeReportLines(route());
		expect(lines[0]).toContain(P);
		expect(lines.join("\n")).toContain("backup");
		expect(lines.join("\n")).toContain("cooldown");
	});
});

describe("ServicesStatusPanel: пометка запасного адреса", () => {
	afterEach(() => {
		setCandidateSource(null);
		endpointRegistry.resetMemory();
	});

	test("без запасных адресов пометки нет, с запасным — тихая пометка", async () => {
		setLocale("ru");
		serviceHealth.value = {
			relay: { status: "ok", ms: 40, fails: 0 },
			blossom: { status: "ok", ms: 40, fails: 0 },
			turn: { status: "ok", ms: 40, fails: 0 },
		};
		const { container } = render(<ServicesStatusPanel />);
		expect(container.textContent).not.toContain(t("unlock.main.connection.viaBackup"));
		setCandidateSource((k) => (k === P ? [P, B] : null));
		const sel = endpointRegistry.selectorFor(P);
		await act(async () => {
			sel.reportOk(B, 30);
		});
		expect(container.textContent).toContain(t("unlock.main.connection.viaBackup"));
	});
});
