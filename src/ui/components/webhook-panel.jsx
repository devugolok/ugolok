// Настройки → Уведомления → «Вебхук» (ТЗ notify-webhook). Мост шлёт на адрес
// владельца подписанный POST «что-то пришло» — без текста и без отправителя.
// Секрет подписи показывается один раз (создание, смена секрета) и нигде на
// устройстве не хранится.
import { useEffect, useId, useState } from "preact/hooks";
import { t, currentLocale } from "../signals/i18n.js";
import IconCopy from "../icons/copy.jsx";
import IconCheck from "../icons/check.jsx";
import IconCheckCircleFill from "../icons/check-circle-fill.jsx";
import IconWarning from "../icons/warning.jsx";
import {
	WEBHOOK_KINDS,
	WEBHOOK_WINDOW_DEFAULT,
	WEBHOOK_WINDOW_MAX,
	WEBHOOK_WINDOW_MIN,
	createWebhookForAccount,
	deleteWebhookForAccount,
	loadWebhook,
	testWebhookForAccount,
	updateWebhookForAccount,
	webhookBridgeUrl,
} from "../../domain/push/webhook.js";
import { validateWebhookHeaderName, validateWebhookHeaderValue } from "../../domain/push/webhook-header.js";

const KIND_LABEL = { messages: "settings.webhook.kindMessages", requests: "settings.webhook.kindRequests", calls: "settings.webhook.kindCalls" };

// Причина ошибки моста (поле error) → ключ перевода. Неизвестное — общий текст.
export function webhookErrorKey(reason) {
	if (!reason) return "settings.webhook.errors.generic";
	if (reason === "url-scheme") return "settings.webhook.errors.urlScheme";
	if (reason === "url-ip-literal") return "settings.webhook.errors.urlIp";
	if (["url-host-internal", "url-host-denied", "url-host-not-allowed", "forbidden-address"].includes(reason)) return "settings.webhook.errors.urlInternal";
	if (reason.startsWith("url-")) return "settings.webhook.errors.urlInvalid";
	if (reason === "not-a-writer") return "settings.webhook.errors.notAWriter";
	if (reason === "rate-limited") return "settings.webhook.errors.rateLimited";
	if (reason === "unavailable" || reason === "no-bridge") return "settings.webhook.errors.unavailable";
	if (reason === "bad-header-name") return "settings.webhook.errors.headerName";
	if (reason === "reserved-header") return "settings.webhook.errors.headerReserved";
	if (reason === "bad-header-value") return "settings.webhook.errors.headerValue";
	if (reason === "header-value-required") return "settings.webhook.errors.headerValueRequired";
	if (reason === "bad-chat-names") return "settings.webhook.errors.chatNames";
	if (reason === "too-many-chat-names") return "settings.webhook.errors.tooManyChatNames";
	if (reason === "chat-names-disabled") return "settings.webhook.errors.chatNamesDisabled";
	return "settings.webhook.errors.generic";
}

// Код последней доставки (DeliveryResult.Code) → понятная строка.
export function deliveryCodeText(code) {
	if (!code || code === "ok") return "";
	if (code === "timeout") return t("settings.webhook.delivery.timeout");
	if (code === "network") return t("settings.webhook.delivery.network");
	if (code === "redirect") return t("settings.webhook.delivery.redirect");
	if (code === "forbidden-address" || code === "bad-url") return t("settings.webhook.errors.urlInternal");
	if (code.startsWith("http-")) return t("settings.webhook.delivery.http", { code: code.slice(5) });
	return code;
}

function fmtDate(sec) {
	if (!sec) return "";
	try {
		return new Intl.DateTimeFormat(currentLocale.value, { dateStyle: "medium", timeStyle: "short" }).format(new Date(sec * 1000));
	} catch {
		return new Date(sec * 1000).toLocaleString();
	}
}

function SecretBox({ secret, onDone }) {
	const [copied, setCopied] = useState(false);
	async function copy() {
		try {
			await navigator.clipboard.writeText(secret);
			setCopied(true);
			setTimeout(() => setCopied(false), 2000);
		} catch {
			// буфер недоступен — секрет виден, можно выделить вручную
		}
	}
	return (
		<div class="callout stack" role="status" style={{ "--gap": "var(--space-2xs)" }}>
			<strong>{t("settings.webhook.secretTitle")}</strong>
			<span class="t-hint">{t("settings.webhook.secretHint")}</span>
			<div class="row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
				<code class="srv__url" style={{ wordBreak: "break-all", userSelect: "all" }}>
					{secret}
				</code>
				<button type="button" class={`icon-btn${copied ? " icon-btn--good" : ""}`} onClick={copy} aria-label={t(copied ? "settings.webhook.copiedButton" : "settings.webhook.copyButton")}>
					{copied ? <IconCheck /> : <IconCopy />}
				</button>
			</div>
			<button type="button" class="btn btn--secondary rigid" onClick={onDone}>
				{t("settings.webhook.secretDoneButton")}
			</button>
		</div>
	);
}

export default function WebhookPanel({ ownerPubkey, privKey, dbKey }) {
	const id = useId();
	const bridge = webhookBridgeUrl();
	const [phase, setPhase] = useState("loading"); // loading | none | ready | unavailable
	const [status, setStatus] = useState(null);
	const [url, setUrl] = useState("");
	const [kinds, setKinds] = useState(WEBHOOK_KINDS);
	const [windowSec, setWindowSec] = useState(WEBHOOK_WINDOW_DEFAULT);
	const [suppressOwn, setSuppressOwn] = useState(true);
	// Заголовок авторизации (§5.4). Значение — секрет: в поле только то, что
	// пользователь вводит сейчас; мост его не возвращает, после сохранения поле очищается.
	const [headerName, setHeaderName] = useState("");
	const [headerValue, setHeaderValue] = useState("");
	// Имена бесед (§3.1, Н1) — по умолчанию выключено, с предупреждением.
	const [chatNames, setChatNames] = useState(false);
	const [secret, setSecret] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [note, setNote] = useState("");

	function adopt(st) {
		setStatus(st);
		if (!st) {
			setPhase("none");
			return;
		}
		setPhase("ready");
		setUrl(st.url ?? "");
		setKinds(st.kinds ?? []);
		setWindowSec(st.window_sec ?? WEBHOOK_WINDOW_DEFAULT);
		setSuppressOwn(Boolean(st.own_suppressed));
		setHeaderName(st.auth_header_name ?? "");
		setHeaderValue("");
		setChatNames(Boolean(st.chat_names_enabled));
		if (st.secret) setSecret(st.secret);
	}

	useEffect(() => {
		if (!bridge || !privKey) {
			setPhase("unavailable");
			return;
		}
		let alive = true;
		loadWebhook(ownerPubkey, privKey)
			.then((st) => alive && adopt(st))
			.catch(() => alive && setPhase("unavailable"));
		return () => {
			alive = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ownerPubkey, bridge]);

	async function run(action) {
		setBusy(true);
		setError("");
		setNote("");
		try {
			await action();
		} catch (e) {
			setError(t(webhookErrorKey(e?.reason)));
		} finally {
			setBusy(false);
		}
	}

	// Проверка заголовка до запроса (мост проверяет так же). valueRequired —
	// значения ещё нет на мосту, поэтому пустое поле недопустимо.
	function headerProblem(valueRequired) {
		const name = headerName.trim();
		if (!name) return headerValue ? "bad-header-name" : "";
		const r = validateWebhookHeaderName(name);
		if (r) return r;
		if (!headerValue) return valueRequired ? "header-value-required" : "";
		return validateWebhookHeaderValue(headerValue);
	}
	function failWith(reason) {
		setError(t(webhookErrorKey(reason)));
	}

	const create = () => {
		const problem = headerProblem(true);
		if (problem) return failWith(problem);
		const settings = { url: url.trim(), kinds, windowSec, suppressOwn };
		if (headerName.trim()) settings.authHeader = { name: headerName.trim(), value: headerValue };
		if (chatNames) settings.chatNames = true;
		run(async () => adopt(await createWebhookForAccount(ownerPubkey, privKey, dbKey, settings)));
	};
	const saveHeader = () => {
		const name = headerName.trim();
		if (!name && !headerValue) return save({ authHeader: null });
		const problem = headerProblem(!status?.auth_header_set);
		if (problem) return failWith(problem);
		save({ authHeader: headerValue ? { name, value: headerValue } : { name } });
	};
	const clearHeader = () => save({ authHeader: null });
	const save = (patch) => run(async () => adopt(await updateWebhookForAccount(ownerPubkey, privKey, dbKey, patch)));
	const test = () =>
		run(async () => {
			const res = await testWebhookForAccount(privKey);
			adopt(res.status);
			setNote(res.ok ? t("settings.webhook.testOk") : t("settings.webhook.testFail", { reason: deliveryCodeText(res.code) }));
		});
	const rotate = () => {
		if (window.confirm(t("settings.webhook.rotateConfirm"))) save({ rotateSecret: true });
	};
	const remove = () => {
		if (!window.confirm(t("settings.webhook.deleteConfirm"))) return;
		run(async () => {
			await deleteWebhookForAccount(ownerPubkey, privKey);
			setSecret("");
			adopt(null);
			setUrl("");
			setKinds(WEBHOOK_KINDS);
			setWindowSec(WEBHOOK_WINDOW_DEFAULT);
			setSuppressOwn(true);
			setHeaderName("");
			setHeaderValue("");
			setChatNames(false);
		});
	};

	// Отказ моста — переключатель возвращается к тому, что реально на сервере.
	const toggleChatNames = (on) =>
		run(async () => {
			try {
				adopt(await updateWebhookForAccount(ownerPubkey, privKey, dbKey, { chatNames: on }));
			} catch (e) {
				setChatNames(Boolean(status?.chat_names_enabled));
				throw e;
			}
		});

	function toggleKind(kind, on) {
		const next = WEBHOOK_KINDS.filter((k) => (k === kind ? on : kinds.includes(k)));
		setKinds(next);
		if (phase === "ready") save({ kinds: next });
	}

	if (phase === "loading") return <p class="t-hint">{t("settings.webhook.loading")}</p>;
	if (phase === "unavailable") return <p class="t-hint">{t("settings.webhook.errors.unavailable")}</p>;

	const urlChanged = phase === "ready" && url.trim() !== (status?.url ?? "");
	const headerChanged = phase === "ready" && (headerName.trim() !== (status?.auth_header_name ?? "") || headerValue !== "");
	const lastErr = deliveryCodeText(status?.last_error);

	return (
		<div class="stack" style={{ "--gap": "var(--space-m)" }}>
			<p class="callout callout--warn">{t("settings.webhook.privacy")}</p>

			{secret && <SecretBox secret={secret} onDone={() => setSecret("")} />}

			{phase === "ready" && (
				<div class="set-row">
					<span class="set-row__text set-row__text--inline">
						{status.status === "active" ? <IconCheckCircleFill aria-hidden="true" /> : <IconWarning aria-hidden="true" />}
						{t(`settings.webhook.status.${status.status}`)}
						{status.status === "disabled" && status.disabled_reason && ` — ${t(`settings.webhook.disabledReason.${status.disabled_reason}`)}`}
					</span>
					{status.status !== "active" && (
						<button type="button" class="btn btn--secondary rigid" disabled={busy} onClick={() => save({ reenable: true })}>
							{t("settings.webhook.reenableButton")}
						</button>
					)}
				</div>
			)}
			{phase === "ready" && (
				<div class="t-hint stack" style={{ "--gap": "var(--space-3xs)" }}>
					{status.last_ok_at > 0 && <span>{t("settings.webhook.lastOk", { when: fmtDate(status.last_ok_at) })}</span>}
					{lastErr && <span>{t("settings.webhook.lastError", { reason: lastErr })}</span>}
					{status.expires_at > 0 && <span>{t("settings.webhook.expires", { date: fmtDate(status.expires_at) })}</span>}
				</div>
			)}

			<div class="stack" style={{ "--gap": "var(--space-2xs)" }}>
				<label for={`${id}-url`}>{t("settings.webhook.urlLabel")}</label>
				<input
					id={`${id}-url`}
					type="url"
					inputMode="url"
					autoComplete="off"
					spellcheck={false}
					placeholder="https://example.org/hooks/ugolok"
					value={url}
					disabled={busy}
					onInput={(e) => setUrl(e.currentTarget.value)}
				/>
				<span class="t-hint">{t("settings.webhook.urlHint")}</span>
			</div>

			<fieldset class="stack" style={{ "--gap": "var(--space-2xs)", border: 0, padding: 0, margin: 0 }}>
				<legend class="t-title">{t("settings.webhook.authHeaderTitle")}</legend>
				<span class="t-hint" id={`${id}-hdr-hint`}>
					{t("settings.webhook.authHeaderHint")}
				</span>
				{phase === "ready" && status.auth_header_set && (
					<span class="set-row__text set-row__text--inline" role="status">
						<IconCheckCircleFill aria-hidden="true" />
						{t("settings.webhook.authHeaderSet", { name: status.auth_header_name })}
					</span>
				)}
				<label for={`${id}-hdr-name`}>{t("settings.webhook.authHeaderNameLabel")}</label>
				<input
					id={`${id}-hdr-name`}
					type="text"
					autoComplete="off"
					autoCapitalize="off"
					spellcheck={false}
					maxLength={64}
					placeholder="Authorization"
					aria-describedby={`${id}-hdr-hint`}
					value={headerName}
					disabled={busy}
					onInput={(e) => setHeaderName(e.currentTarget.value)}
				/>
				<label for={`${id}-hdr-value`}>{t("settings.webhook.authHeaderValueLabel")}</label>
				<input
					id={`${id}-hdr-value`}
					type="password"
					autoComplete="new-password"
					spellcheck={false}
					maxLength={1024}
					placeholder={phase === "ready" && status.auth_header_set ? t("settings.webhook.authHeaderValueSetPlaceholder") : ""}
					aria-describedby={`${id}-hdr-hint`}
					value={headerValue}
					disabled={busy}
					onInput={(e) => setHeaderValue(e.currentTarget.value)}
				/>
				{phase === "ready" && (headerChanged || status.auth_header_set) && (
					<div class="row" style={{ "--gap": "var(--space-2xs)", flexWrap: "wrap" }}>
						{headerChanged && (
							<button type="button" class="btn btn--secondary rigid" disabled={busy} onClick={saveHeader}>
								{t("settings.webhook.authHeaderSaveButton")}
							</button>
						)}
						{status.auth_header_set && (
							<button type="button" class="btn btn--secondary rigid" disabled={busy} onClick={clearHeader}>
								{t("settings.webhook.authHeaderClearButton")}
							</button>
						)}
					</div>
				)}
			</fieldset>

			<div class="stack" style={{ "--gap": "var(--space-s)" }}>
				<h3 class="t-title">{t("settings.webhook.kindsTitle")}</h3>
				<div class="set-list">
					{WEBHOOK_KINDS.map((k) => (
						<label key={k} class="set-row">
							<span class="set-row__text">{t(KIND_LABEL[k])}</span>
							<input type="checkbox" class="toggle" checked={kinds.includes(k)} disabled={busy} onChange={(e) => toggleKind(k, e.currentTarget.checked)} />
						</label>
					))}
					<label class="set-row">
						<span class="set-row__text">
							<span>{t("settings.webhook.suppressOwnLabel")}</span>
							<span class="t-hint">{t("settings.webhook.suppressOwnHint")}</span>
						</span>
						<input
							type="checkbox"
							class="toggle"
							checked={suppressOwn}
							disabled={busy}
							onChange={(e) => {
								const on = e.currentTarget.checked;
								setSuppressOwn(on);
								if (phase === "ready") save({ suppressOwn: on });
							}}
						/>
					</label>
					<label class="set-row">
						<span class="set-row__text">
							<span>{t("settings.webhook.chatNamesLabel")}</span>
							<span class="t-hint" id={`${id}-names-warn`}>
								{t("settings.webhook.chatNamesWarning")}
							</span>
							{phase === "ready" && status.chat_names_enabled && <span class="t-hint">{t("settings.webhook.chatNamesCount", { count: status.chat_names_count ?? 0 })}</span>}
						</span>
						<input
							type="checkbox"
							class="toggle"
							checked={chatNames}
							disabled={busy}
							aria-describedby={`${id}-names-warn`}
							onChange={(e) => {
								const on = e.currentTarget.checked;
								setChatNames(on);
								if (phase === "ready") toggleChatNames(on);
							}}
						/>
					</label>
					<div class="set-row">
						<div class="set-row__text">
							<label for={`${id}-window`}>{t("settings.webhook.windowLabel", { sec: windowSec })}</label>
							<span class="t-hint">{t("settings.webhook.windowHint")}</span>
						</div>
						<input
							id={`${id}-window`}
							class="set-row__control"
							type="range"
							min={WEBHOOK_WINDOW_MIN}
							max={WEBHOOK_WINDOW_MAX}
							step="5"
							value={windowSec}
							disabled={busy}
							onInput={(e) => setWindowSec(Number(e.currentTarget.value))}
							onChange={(e) => phase === "ready" && save({ windowSec: Number(e.currentTarget.value) })}
						/>
					</div>
				</div>
			</div>

			{error && (
				<p role="alert" class="callout callout--warn">
					{error}
				</p>
			)}
			{note && <p role="status" class="callout">{note}</p>}

			<div class="row" style={{ "--gap": "var(--space-2xs)", flexWrap: "wrap" }}>
				{phase === "none" && (
					<button type="button" class="btn btn--primary" disabled={busy || !url.trim()} onClick={create}>
						{t("settings.webhook.createButton")}
					</button>
				)}
				{phase === "ready" && (
					<>
						{urlChanged && (
							<button type="button" class="btn btn--primary" disabled={busy || !url.trim()} onClick={() => save({ url: url.trim() })}>
								{t("settings.webhook.saveButton")}
							</button>
						)}
						<button type="button" class="btn btn--secondary" disabled={busy} onClick={test}>
							{t("settings.webhook.testButton")}
						</button>
						<button type="button" class="btn btn--secondary" disabled={busy} onClick={rotate}>
							{t("settings.webhook.rotateButton")}
						</button>
						<button type="button" class="btn btn--danger" disabled={busy} onClick={remove}>
							{t("settings.webhook.deleteButton")}
						</button>
					</>
				)}
			</div>
		</div>
	);
}
