// Строка состояния на стартовом экране и лист «Состояние Уголка».
// Одна строка вместо блока «Подключение»: иконка + слова (не только цвет). Замер — один раз при
// открытии экрана и по «Замерить снова», никакого опроса по таймеру (решение пользователя).
// «Другой сервер…» — один адрес: клиент берёт <адрес>/config.json и применяет набор целиком.
import { useState, useEffect, useRef } from "preact/hooks";
import { t, currentLocale } from "../signals/i18n.js";
import { startHealth, measureStartHealth, cancelStartHealth, deriveStartStatus } from "../signals/start-health.js";
import { fetchServerConfig, applyServerConfig, resetServerConfig, currentCustomServer, defaultServerHost } from "../../domain/settings/server-config.js";
import IconCheckCircle from "../icons/check-circle.jsx";
import IconClock from "../icons/clock.jsx";
import IconWarning from "../icons/warning.jsx";
import IconPhoneHangup from "../icons/phone-hangup.jsx";
import IconPhoneCall from "../icons/phone-call.jsx";
import IconChatBubble from "../icons/chat-bubble.jsx";
import IconFolder from "../icons/folder.jsx";
import IconChevronUp from "../icons/chevron-up.jsx";
import IconCross from "../icons/cross.jsx";

// Вид строки по выводу deriveStartStatus: тон, иконка, ключи текста.
const VIEW = {
	checking: { tone: "checking", icon: null, text: "checking" },
	good: { tone: "good", icon: IconCheckCircle, text: "good" },
	slow: { tone: "warn", icon: IconClock, text: "slow", hint: "slowHint" },
	files: { tone: "warn", icon: IconWarning, text: "files", hint: "filesHint" },
	calls: { tone: "warn", icon: IconPhoneHangup, text: "calls", hint: "callsHint" },
	bad: { tone: "bad", icon: IconWarning, text: "bad", hint: "badHint" },
};

function currentHost() {
	const custom = currentCustomServer();
	if (custom?.origin) {
		try {
			return new URL(custom.origin).host;
		} catch {
			// битый адрес в хранилище — показываем официальный
		}
	}
	return defaultServerHost();
}

function rowView(row) {
	const ms = Number.isFinite(row?.ms) ? new Intl.NumberFormat(currentLocale.value).format(row.ms) : "";
	switch (row?.status) {
		case "ok":
			return { tone: "good", Icon: IconCheckCircle, text: t("unlock.start.sheet.okMs", { ms }) };
		case "slow":
			return { tone: "warn", Icon: IconClock, text: t("unlock.start.sheet.slowMs", { ms }) };
		case "bad":
			return { tone: "bad", Icon: IconWarning, text: t("unlock.start.sheet.down") };
		case "later":
			return { tone: "idle", Icon: null, text: t("unlock.start.sheet.later") };
		default:
			return { tone: "idle", Icon: null, text: t("unlock.start.sheet.checking") };
	}
}

function ServiceRow({ Icon, name, tech, row }) {
	const v = rowView(row);
	return (
		<li class={`svc svc--${v.tone}`}>
			<span class="svc__ico" aria-hidden="true">
				<Icon />
			</span>
			<span class="svc__name">
				<span>{name}</span>
				<small>{tech}</small>
			</span>
			<span class="svc__val">
				{v.Icon && <v.Icon aria-hidden="true" />}
				{v.text}
			</span>
		</li>
	);
}

const SERVER_ERRORS = { empty: "errEmpty", invalid: "errInvalid", unreachable: "errUnreachable", "not-config": "errNotConfig", incomplete: "errIncomplete" };

function ServerForm({ onDone, onCancel, onChanged }) {
	const [input, setInput] = useState("");
	const [busy, setBusy] = useState(false);
	const [found, setFound] = useState(null);
	const [error, setError] = useState("");
	const hasCustom = Boolean(currentCustomServer());

	async function submit(e) {
		e.preventDefault();
		if (busy) return;
		setError("");
		if (found) {
			applyServerConfig(found);
			onChanged();
			onDone();
			return;
		}
		setBusy(true);
		const res = await fetchServerConfig(input);
		setBusy(false);
		if (res.ok) setFound(res);
		else setError(t(`unlock.start.server.${SERVER_ERRORS[res.error] ?? "errUnreachable"}`));
	}

	return (
		<form class="stack" style={{ "--gap": "var(--space-s)" }} onSubmit={submit}>
			<p class="t-hint">{t("unlock.start.server.text")}</p>
			<div class="form-group">
				<label for="start-server">{t("unlock.start.server.label")}</label>
				<input
					id="start-server"
					type="text"
					inputmode="url"
					autocomplete="off"
					autocapitalize="off"
					spellcheck={false}
					placeholder={t("unlock.start.server.placeholder")}
					value={input}
					data-autofocus
					onInput={(e) => {
						setInput(e.currentTarget.value);
						setFound(null);
						setError("");
					}}
				/>
			</div>
			<p class="svc-msg" role="status">
				{busy && t("unlock.start.server.finding")}
				{found && (
					<span class="svc-msg--ok">
						<IconCheckCircle aria-hidden="true" /> {t(found.hasCalls ? "unlock.start.server.foundCalls" : "unlock.start.server.foundNoCalls", { name: found.name })}
					</span>
				)}
			</p>
			{error && (
				<p role="alert" class="svc-msg--bad">
					{error}
				</p>
			)}
			<div class="sheet-actions">
				<button type="submit" class="btn btn--primary" disabled={busy}>
					{found ? t("unlock.start.server.connect") : t("unlock.start.server.check")}
				</button>
				<button type="button" class="btn btn--secondary" onClick={onCancel}>
					{t("common.cancel")}
				</button>
			</div>
			{hasCustom && (
				<div class="sheet-links">
					<button
						type="button"
						onClick={() => {
							resetServerConfig();
							onChanged();
							onDone();
						}}
					>
						{t("unlock.start.server.reset", { host: defaultServerHost() })}
					</button>
				</div>
			)}
		</form>
	);
}

function StatusSheet({ onClose }) {
	const ref = useRef(null);
	const [form, setForm] = useState(false);
	const [host, setHost] = useState(currentHost);
	const h = startHealth.value;
	const checking = h.relay.status === "checking" || h.blossom.status === "checking";

	useEffect(() => {
		const root = ref.current;
		root?.querySelector("[data-autofocus]")?.focus();
		function onKey(e) {
			if (e.key === "Escape") {
				e.stopPropagation();
				onClose();
				return;
			}
			if (e.key !== "Tab" || !root) return;
			// Фокус не уходит из окна: Tab с последнего — на первый, Shift+Tab с первого — на последний.
			const items = [...root.querySelectorAll("button:not([disabled]), input:not([disabled])")];
			if (items.length === 0) return;
			const first = items[0];
			const last = items[items.length - 1];
			if (e.shiftKey && document.activeElement === first) {
				e.preventDefault();
				last.focus();
			} else if (!e.shiftKey && document.activeElement === last) {
				e.preventDefault();
				first.focus();
			}
		}
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose, form]);

	const title = t("unlock.start.sheet.title");
	return (
		<div class="sheet-backdrop sheet-backdrop--center" onClick={onClose}>
			<section ref={ref} class="sheet sheet--dialog" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
				<div class="sheet__grip" aria-hidden="true" />
				<header class="sheet__head">
					<h2 class="sheet__title">{title}</h2>
					<button type="button" class="icon-btn" data-autofocus={form ? undefined : ""} onClick={onClose} aria-label={t("common.close")} title={t("common.close")}>
						<IconCross />
					</button>
				</header>
				<p class="t-hint">{t("unlock.start.sheet.server", { host })}</p>
				{form ? (
					<ServerForm onDone={() => setForm(false)} onCancel={() => setForm(false)} onChanged={() => { setHost(currentHost()); measureStartHealth(); }} />
				) : (
					<>
						<ul class="svc-list" aria-live="polite">
							<ServiceRow Icon={IconChatBubble} name={t("unlock.start.sheet.messages")} tech="relay" row={h.relay} />
							<ServiceRow Icon={IconFolder} name={t("unlock.start.sheet.files")} tech="Blossom" row={h.blossom} />
							<ServiceRow Icon={IconPhoneCall} name={t("unlock.start.sheet.calls")} tech="TURN" row={h.turn} />
						</ul>
						<div class="sheet-actions">
							<button type="button" class="btn btn--secondary" disabled={checking} onClick={() => measureStartHealth()}>
								{t("unlock.start.sheet.remeasure")}
							</button>
						</div>
						<div class="sheet-links">
							<button type="button" onClick={() => setForm(true)}>
								{t("unlock.start.sheet.otherServer")}
							</button>
						</div>
					</>
				)}
			</section>
		</div>
	);
}

export default function StartStatus() {
	const [open, setOpen] = useState(false);
	const btn = useRef(null);

	useEffect(() => {
		measureStartHealth();
		return cancelStartHealth;
	}, []);

	const kind = deriveStartStatus(startHealth.value);
	const view = VIEW[kind === "idle" ? "checking" : kind];
	const Lead = view.icon;
	function close() {
		setOpen(false);
		btn.current?.focus();
	}
	return (
		<>
			<button
				ref={btn}
				type="button"
				class={`status status--${view.tone}`}
				aria-haspopup="dialog"
				aria-expanded={open ? "true" : "false"}
				aria-live="polite"
				onClick={() => setOpen(true)}
			>
				{Lead ? <Lead class="icon status__lead" aria-hidden="true" /> : <span class="status__dot" aria-hidden="true" />}
				<span class="status__text">
					<span>{t(`unlock.start.status.${view.text}`)}</span>
					{view.hint && <small>{t(`unlock.start.status.${view.hint}`)}</small>}
				</span>
				<IconChevronUp class="icon status__chev" aria-hidden="true" />
			</button>
			{open && <StatusSheet onClose={close} />}
		</>
	);
}
