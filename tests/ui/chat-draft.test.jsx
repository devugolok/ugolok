// Черновик поля ввода чата: загрузка при входе, не затирает уже набранное, сохранение с задержкой и при уходе.
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, cleanup } from "@testing-library/preact";
import { act } from "preact/test-utils";

const saved = [];
let draftResolve;
vi.mock("../../src/ui/signals/transport.js", () => ({ publish: () => {} }));
vi.mock("../../src/ui/signals/chats.js", () => ({
	saveChatDraftAction: async (_o, _p, _d, contact, value) => saved.push([contact, value]),
}));
vi.mock("../../src/domain/messaging/drafts.js", () => ({
	getDraft: () => new Promise((r) => (draftResolve = r)),
}));
const { useChatDraft } = await import("../../src/ui/screens/chat/use-chat-draft.js");

let api;
function Probe({ contactPubkey }) {
	api = useChatDraft({ ownerPubkey: "me", privKey: null, dbKey: null, contactPubkey });
	return <span data-testid="text">{api.text}</span>;
}

beforeEach(() => {
	saved.length = 0;
	cleanup();
	vi.useRealTimers();
});

describe("черновик чата", () => {
	test("сохранённый черновик подставляется при входе в чат", async () => {
		const { getByTestId } = render(<Probe contactPubkey="anna" />);
		await act(async () => draftResolve("привет"));
		expect(getByTestId("text").textContent).toBe("привет");
	});

	test("поздно пришедший черновик не затирает уже набранный текст", async () => {
		const { getByTestId } = render(<Probe contactPubkey="anna" />);
		act(() => api.applyTextChange("новое"));
		await act(async () => draftResolve("старое"));
		expect(getByTestId("text").textContent).toBe("новое");
	});

	test("набор сохраняется через 1 с один раз; при уходе из чата — сразу", async () => {
		vi.useFakeTimers();
		const { unmount } = render(<Probe contactPubkey="anna" />);
		act(() => api.applyTextChange("п"));
		act(() => api.applyTextChange("пр"));
		await act(async () => vi.advanceTimersByTime(1000));
		expect(saved).toEqual([["anna", "пр"]]);
		act(() => api.applyTextChange("при"));
		unmount();
		expect(saved).toEqual([["anna", "пр"], ["anna", "при"]]);
	});
});
