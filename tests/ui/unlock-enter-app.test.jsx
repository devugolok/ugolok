// Вход после расшифровки ключа и разблокировка входящим звонком — вынесены из
// стартового экрана; здесь проверяется порядок шагов, который раньше жил внутри компонента.
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, cleanup } from "@testing-library/preact";
import { act } from "preact/test-utils";

const calls = [];
const vault = {
	setOverLockScreen: vi.fn(async (v) => calls.push(["overLock", v])),
	status: vi.fn(async () => ({ enrolled: true })),
	unlock: vi.fn(async () => ({ privKeyB64: "AQID" })),
};
const push = { takePendingCall: vi.fn(async () => null), onOpen: vi.fn(() => () => {}) };
vi.mock("../../src/platform/index.js", () => ({ getPlatform: () => ({ callVault: vault, push }) }));
vi.mock("../../src/ui/signals/auth.js", () => ({
	login: (...a) => calls.push(["login", ...a]),
	setRememberedAccountId: (id) => calls.push(["remember", id]),
	dbKeySig: { value: "sig" },
	currentUser: { value: null },
}));
vi.mock("../../src/ui/router.js", () => ({ navigate: (to) => calls.push(["navigate", to]) }));
vi.mock("../../src/ui/signals/call.js", () => ({ armIncomingAutoAnswer: () => calls.push(["autoAnswer"]) }));
vi.mock("../../src/domain/push/registration.js", () => ({ syncPushOnLogin: async () => {} }));
vi.mock("../../src/core/crypto/keystore.js", () => ({
	recordLastUnlock: async () => {},
	listAccounts: async () => [{ id: "acc1", login: "anna" }],
}));
vi.mock("../../src/core/crypto/unlock-session.js", () => ({
	saveUnlockSession: async (id) => calls.push(["saveSession", id]),
}));
vi.mock("../../src/domain/settings/ui-settings.js", () => ({ loadUiSettings: async () => ({ customPalette: null, uiScale: 1, themeMode: "dark" }) }));
vi.mock("../../src/domain/auth/call-unlock.js", () => ({
	offerCallUnlockEnrollment: vi.fn(async () => false),
	warmCallMicrophone: async () => {},
	b64ToBytes: (s) => (s === "AQID" ? new Uint8Array([1, 2, 3]) : null),
	shouldArmAutoAnswer: ({ accepted, declined } = {}) => accepted === true && declined !== true,
}));

const { enterApp, resumeApp } = await import("../../src/ui/screens/unlock/enter-app.js");
const { useCallUnlock } = await import("../../src/ui/screens/unlock/use-call-unlock.js");
const { offerCallUnlockEnrollment } = await import("../../src/domain/auth/call-unlock.js");

beforeEach(() => {
	calls.length = 0;
	vi.clearAllMocks();
	cleanup();
});

describe("вход после расшифровки ключа", () => {
	test("обычный вход: сессия, запомнить аккаунт, снять показ над экраном блокировки, переход и предложение «звонок разблокирует»", async () => {
		await enterApp("acc1", "anna", new Uint8Array([9]));
		const names = calls.map((c) => c[0]);
		expect(names.slice(0, 4)).toEqual(["login", "remember", "saveSession", "overLock"]);
		expect(calls).toContainEqual(["overLock", false]);
		expect(names).toContain("navigate");
		expect(names).not.toContain("autoAnswer");
		expect(offerCallUnlockEnrollment).toHaveBeenCalledOnce();
	});

	test("повторный заход: сессия без смены адреса и без вопроса про звонок", async () => {
		await resumeApp("acc1", "anna", new Uint8Array([9]));
		const names = calls.map((c) => c[0]);
		expect(names).toContain("login");
		expect(names).toContain("remember");
		expect(names).toContain("saveSession");
		expect(names).not.toContain("navigate");
		expect(names).not.toContain("overLock");
		expect(names).not.toContain("autoAnswer");
		expect(offerCallUnlockEnrollment).not.toHaveBeenCalled();
	});

	test("вход из звонка: автоответ взводится до первого await, предложения нет", async () => {
		const pending = enterApp("acc1", "anna", new Uint8Array([9]), { fromCall: true });
		expect(calls.map((c) => c[0])).toEqual(["login", "remember", "saveSession", "autoAnswer"]);
		await pending;
		expect(offerCallUnlockEnrollment).not.toHaveBeenCalled();
	});
});

describe("разблокировка входящим звонком", () => {
	function Probe({ onEnter }) {
		useCallUnlock(onEnter);
		return null;
	}

	test("звонок в ожидании и сейф заведён — ключ из сейфа, вход с fromCall", async () => {
		push.takePendingCall.mockResolvedValueOnce({ accountId: "acc1", accepted: true });
		const onEnter = vi.fn(async () => {});
		await act(async () => {
			render(<Probe onEnter={onEnter} />);
		});
		await vi.waitFor(() => expect(onEnter).toHaveBeenCalled());
		expect(onEnter).toHaveBeenCalledWith("acc1", "anna", new Uint8Array([1, 2, 3]), { fromCall: true });
		expect(vault.setOverLockScreen).toHaveBeenCalledWith(true);
	});

	test("открытие без Принять не входит и не берёт трубку", async () => {
		push.takePendingCall.mockResolvedValueOnce({ accountId: "acc1" });
		const onEnter = vi.fn();
		await act(async () => {
			render(<Probe onEnter={onEnter} />);
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(onEnter).not.toHaveBeenCalled();
		expect(vault.unlock).not.toHaveBeenCalled();
	});

	test("нет звонка в ожидании — сейф не трогаем и не входим", async () => {
		const onEnter = vi.fn();
		await act(async () => {
			render(<Probe onEnter={onEnter} />);
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(onEnter).not.toHaveBeenCalled();
		expect(vault.unlock).not.toHaveBeenCalled();
		expect(push.onOpen).toHaveBeenCalledOnce();
	});
});
