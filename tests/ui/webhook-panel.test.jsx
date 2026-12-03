// Настройки → Уведомления → Вебхук (ТЗ notify-webhook): подключение, секрет один раз,
// переключатели типов сохраняются сразу, «канал выключен на мосту».
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/preact";

const api = vi.hoisted(() => ({ load: vi.fn(), create: vi.fn(), update: vi.fn(), test: vi.fn(), del: vi.fn(), bridge: "https://relay.example/push" }));
vi.mock("../../src/domain/push/webhook.js", () => ({
	WEBHOOK_KINDS: ["messages", "requests", "calls"],
	WEBHOOK_WINDOW_MIN: 10,
	WEBHOOK_WINDOW_MAX: 300,
	WEBHOOK_WINDOW_DEFAULT: 30,
	webhookBridgeUrl: () => api.bridge,
	loadWebhook: (...a) => api.load(...a),
	createWebhookForAccount: (...a) => api.create(...a),
	updateWebhookForAccount: (...a) => api.update(...a),
	testWebhookForAccount: (...a) => api.test(...a),
	deleteWebhookForAccount: (...a) => api.del(...a),
}));

const { default: WebhookPanel, webhookErrorKey, deliveryCodeText } = await import("../../src/ui/components/webhook-panel.jsx");
const { t } = await import("../../src/ui/signals/i18n.js");

const PRIV = new Uint8Array(32).fill(1);
const ACTIVE = { status: "active", url: "https://hook.example/x", kinds: ["messages", "requests", "calls"], window_sec: 30, own_suppressed: true, expires_at: 2000000000 };

beforeEach(() => {
	api.bridge = "https://relay.example/push";
	for (const k of ["load", "create", "update", "test", "del"]) api[k].mockReset();
});

describe("WebhookPanel", () => {
	test("нет вебхука → ввод адреса и «Подключить»; секрет показывается после создания", async () => {
		api.load.mockResolvedValue(null);
		api.create.mockResolvedValue({ ...ACTIVE, secret: "whsec_TEST" });
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		const btn = await screen.findByRole("button", { name: t("settings.webhook.createButton") });
		expect(btn.disabled).toBe(true);
		fireEvent.input(screen.getByLabelText(t("settings.webhook.urlLabel")), { target: { value: " https://hook.example/x " } });
		expect(btn.disabled).toBe(false);
		fireEvent.click(btn);
		await screen.findByText("whsec_TEST");
		expect(api.create).toHaveBeenCalledWith("aa", PRIV, null, { url: "https://hook.example/x", kinds: ["messages", "requests", "calls"], windowSec: 30, suppressOwn: true });
		expect(screen.getByText(t("settings.webhook.status.active"))).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: t("settings.webhook.secretDoneButton") }));
		expect(screen.queryByText("whsec_TEST")).toBeNull();
	});

	test("переключатель типа сохраняется сразу", async () => {
		api.load.mockResolvedValue(ACTIVE);
		api.update.mockResolvedValue({ ...ACTIVE, kinds: ["messages", "requests"] });
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		const calls = await screen.findByLabelText(t("settings.webhook.kindCalls"));
		fireEvent.click(calls);
		await waitFor(() => expect(api.update).toHaveBeenCalledWith("aa", PRIV, null, { kinds: ["messages", "requests"] }));
	});

	test("ошибка моста → понятный текст", async () => {
		api.load.mockResolvedValue(null);
		api.create.mockRejectedValue(Object.assign(new Error("x"), { status: 400, reason: "url-scheme" }));
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		fireEvent.input(await screen.findByLabelText(t("settings.webhook.urlLabel")), { target: { value: "http://x" } });
		fireEvent.click(screen.getByRole("button", { name: t("settings.webhook.createButton") }));
		expect((await screen.findByRole("alert")).textContent).toBe(t("settings.webhook.errors.urlScheme"));
	});

	test("выключен на мосту / нет моста → «недоступно»", async () => {
		api.load.mockRejectedValue(Object.assign(new Error("x"), { reason: "unavailable" }));
		const { unmount } = render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		await screen.findByText(t("settings.webhook.errors.unavailable"));
		unmount();
		api.bridge = "";
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		await screen.findByText(t("settings.webhook.errors.unavailable"));
		expect(api.load).toHaveBeenCalledTimes(1);
	});

	test("выключенный вебхук: причина и «Включить снова»", async () => {
		api.load.mockResolvedValue({ ...ACTIVE, status: "disabled", disabled_reason: "failures", last_error: "http-500" });
		api.update.mockResolvedValue(ACTIVE);
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		await screen.findByText(t("settings.webhook.lastError", { reason: t("settings.webhook.delivery.http", { code: "500" }) }));
		fireEvent.click(screen.getByRole("button", { name: t("settings.webhook.reenableButton") }));
		await waitFor(() => expect(api.update).toHaveBeenCalledWith("aa", PRIV, null, { reenable: true }));
	});
});

describe("WebhookPanel: заголовок авторизации (§5.4)", () => {
	test("создание с заголовком; значение — маскированное поле", async () => {
		api.load.mockResolvedValue(null);
		api.create.mockResolvedValue({ ...ACTIVE, secret: "whsec_TEST", auth_header_name: "X-Sender-Key", auth_header_set: true });
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		fireEvent.input(await screen.findByLabelText(t("settings.webhook.urlLabel")), { target: { value: "https://hook.example/x" } });
		const value = screen.getByLabelText(t("settings.webhook.authHeaderValueLabel"));
		expect(value.type).toBe("password");
		expect(value.autocomplete).toBe("new-password");
		expect(screen.getByText(t("settings.webhook.authHeaderHint"))).toBeTruthy();
		fireEvent.input(screen.getByLabelText(t("settings.webhook.authHeaderNameLabel")), { target: { value: "X-Sender-Key" } });
		fireEvent.input(value, { target: { value: "sk_test_value" } });
		fireEvent.click(screen.getByRole("button", { name: t("settings.webhook.createButton") }));
		await screen.findByText("whsec_TEST");
		expect(api.create).toHaveBeenCalledWith("aa", PRIV, null, {
			url: "https://hook.example/x",
			kinds: ["messages", "requests", "calls"],
			windowSec: 30,
			suppressOwn: true,
			authHeader: { name: "X-Sender-Key", value: "sk_test_value" },
		});
		// после ответа моста значение в поле не остаётся
		expect(screen.getByLabelText(t("settings.webhook.authHeaderValueLabel")).value).toBe("");
		expect(screen.getByText(t("settings.webhook.authHeaderSet", { name: "X-Sender-Key" }))).toBeTruthy();
	});

	test("служебное имя или имя без значения — ошибка без запроса", async () => {
		api.load.mockResolvedValue(null);
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		fireEvent.input(await screen.findByLabelText(t("settings.webhook.urlLabel")), { target: { value: "https://hook.example/x" } });
		const name = screen.getByLabelText(t("settings.webhook.authHeaderNameLabel"));
		fireEvent.input(name, { target: { value: "X-Ugolok-Signature" } });
		fireEvent.input(screen.getByLabelText(t("settings.webhook.authHeaderValueLabel")), { target: { value: "v" } });
		fireEvent.click(screen.getByRole("button", { name: t("settings.webhook.createButton") }));
		expect((await screen.findByRole("alert")).textContent).toBe(t("settings.webhook.errors.headerReserved"));
		fireEvent.input(name, { target: { value: "X-Sender-Key" } });
		fireEvent.input(screen.getByLabelText(t("settings.webhook.authHeaderValueLabel")), { target: { value: "" } });
		fireEvent.click(screen.getByRole("button", { name: t("settings.webhook.createButton") }));
		await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(t("settings.webhook.errors.headerValueRequired")));
		expect(api.create).not.toHaveBeenCalled();
	});

	test("заданный заголовок: признак, замена значения, переименование, сброс", async () => {
		const withHeader = { ...ACTIVE, auth_header_name: "X-Sender-Key", auth_header_set: true };
		api.load.mockResolvedValue(withHeader);
		api.update.mockResolvedValue(withHeader);
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		await screen.findByText(t("settings.webhook.authHeaderSet", { name: "X-Sender-Key" }));
		const value = screen.getByLabelText(t("settings.webhook.authHeaderValueLabel"));
		expect(value.value).toBe("");
		expect(value.placeholder).toBe(t("settings.webhook.authHeaderValueSetPlaceholder"));
		expect(screen.queryByRole("button", { name: t("settings.webhook.authHeaderSaveButton") })).toBeNull();

		fireEvent.input(value, { target: { value: "sk_new" } });
		fireEvent.click(screen.getByRole("button", { name: t("settings.webhook.authHeaderSaveButton") }));
		await waitFor(() => expect(api.update).toHaveBeenLastCalledWith("aa", PRIV, null, { authHeader: { name: "X-Sender-Key", value: "sk_new" } }));
		await waitFor(() => expect(screen.getByLabelText(t("settings.webhook.authHeaderValueLabel")).value).toBe(""));

		fireEvent.input(screen.getByLabelText(t("settings.webhook.authHeaderNameLabel")), { target: { value: "Authorization" } });
		fireEvent.click(screen.getByRole("button", { name: t("settings.webhook.authHeaderSaveButton") }));
		await waitFor(() => expect(api.update).toHaveBeenLastCalledWith("aa", PRIV, null, { authHeader: { name: "Authorization" } }));

		api.update.mockResolvedValue({ ...ACTIVE, auth_header_set: false });
		fireEvent.click(await screen.findByRole("button", { name: t("settings.webhook.authHeaderClearButton") }));
		await waitFor(() => expect(api.update).toHaveBeenLastCalledWith("aa", PRIV, null, { authHeader: null }));
		await waitFor(() => expect(screen.queryByRole("button", { name: t("settings.webhook.authHeaderClearButton") })).toBeNull());
		expect(screen.getByLabelText(t("settings.webhook.authHeaderNameLabel")).value).toBe("");
	});
});

describe("WebhookPanel: имена бесед (§3.1, Н1)", () => {
	test("русский текст предупреждения — дословно из ТЗ §3.1", async () => {
		const ru = (await import("../../src/ui/i18n/locales/ru.json", { with: { type: "json" } })).default;
		expect(ru.settings.webhook.chatNamesWarning).toBe(
			"Имена собеседников и групп будут храниться на сервере Уголка (в зашифрованном виде) и приходить на адрес вебхука вместе с уведомлением. Сервис, который принимает вебхук, будет видеть, кто и когда вам пишет. Текст сообщений по-прежнему не передаётся.",
		);
	});

	test("по умолчанию выключено, предупреждение видно; включение при создании", async () => {
		api.load.mockResolvedValue(null);
		api.create.mockResolvedValue({ ...ACTIVE, secret: "whsec_T", chat_names_enabled: true, chat_names_count: 3 });
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		const toggle = await screen.findByLabelText(t("settings.webhook.chatNamesLabel"), { exact: false });
		expect(toggle.checked).toBe(false);
		expect(screen.getByText(t("settings.webhook.chatNamesWarning"))).toBeTruthy();
		fireEvent.click(toggle);
		fireEvent.input(screen.getByLabelText(t("settings.webhook.urlLabel")), { target: { value: "https://hook.example/x" } });
		fireEvent.click(screen.getByRole("button", { name: t("settings.webhook.createButton") }));
		await screen.findByText("whsec_T");
		expect(api.create.mock.calls[0][3]).toMatchObject({ chatNames: true });
		expect(screen.getByText(t("settings.webhook.chatNamesCount", { count: 3 }))).toBeTruthy();
	});

	test("готовый вебхук: переключатель сохраняется сразу; выключение — chatNames:false", async () => {
		api.load.mockResolvedValue({ ...ACTIVE, chat_names_enabled: true, chat_names_count: 2 });
		api.update.mockResolvedValue({ ...ACTIVE, chat_names_enabled: false, chat_names_count: 0 });
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		const toggle = await screen.findByLabelText(t("settings.webhook.chatNamesLabel"), { exact: false });
		expect(toggle.checked).toBe(true);
		fireEvent.click(toggle);
		await waitFor(() => expect(api.update).toHaveBeenCalledWith("aa", PRIV, null, { chatNames: false }));
		await waitFor(() => expect(toggle.checked).toBe(false));
	});

	test("отказ моста — переключатель возвращается, понятная ошибка", async () => {
		api.load.mockResolvedValue({ ...ACTIVE, chat_names_enabled: false });
		api.update.mockRejectedValue(Object.assign(new Error("x"), { status: 400, reason: "too-many-chat-names" }));
		render(<WebhookPanel ownerPubkey="aa" privKey={PRIV} dbKey={null} />);
		const toggle = await screen.findByLabelText(t("settings.webhook.chatNamesLabel"), { exact: false });
		fireEvent.click(toggle);
		expect((await screen.findByRole("alert")).textContent).toBe(t("settings.webhook.errors.tooManyChatNames"));
		expect(toggle.checked).toBe(false);
	});
});

describe("коды → тексты", () => {
	test("webhookErrorKey", () => {
		expect(webhookErrorKey("url-ip-literal")).toBe("settings.webhook.errors.urlIp");
		expect(webhookErrorKey("url-host-internal")).toBe("settings.webhook.errors.urlInternal");
		expect(webhookErrorKey("url-port")).toBe("settings.webhook.errors.urlInvalid");
		expect(webhookErrorKey("not-a-writer")).toBe("settings.webhook.errors.notAWriter");
		expect(webhookErrorKey("rate-limited")).toBe("settings.webhook.errors.rateLimited");
		expect(webhookErrorKey("no-bridge")).toBe("settings.webhook.errors.unavailable");
		expect(webhookErrorKey(undefined)).toBe("settings.webhook.errors.generic");
		expect(webhookErrorKey("weird")).toBe("settings.webhook.errors.generic");
		expect(webhookErrorKey("bad-header-name")).toBe("settings.webhook.errors.headerName");
		expect(webhookErrorKey("reserved-header")).toBe("settings.webhook.errors.headerReserved");
		expect(webhookErrorKey("bad-header-value")).toBe("settings.webhook.errors.headerValue");
		expect(webhookErrorKey("header-value-required")).toBe("settings.webhook.errors.headerValueRequired");
		expect(webhookErrorKey("bad-chat-names")).toBe("settings.webhook.errors.chatNames");
		expect(webhookErrorKey("too-many-chat-names")).toBe("settings.webhook.errors.tooManyChatNames");
		expect(webhookErrorKey("chat-names-disabled")).toBe("settings.webhook.errors.chatNamesDisabled");
	});
	test("deliveryCodeText", () => {
		expect(deliveryCodeText("ok")).toBe("");
		expect(deliveryCodeText("timeout")).toBe(t("settings.webhook.delivery.timeout"));
		expect(deliveryCodeText("http-503")).toBe(t("settings.webhook.delivery.http", { code: "503" }));
	});
});
