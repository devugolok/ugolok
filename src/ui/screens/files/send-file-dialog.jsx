// Диалог «Отправить» файл: свои каналы и контакты галочками, у каждой строки своя подпись.
// Закрытие выбрасывает выбор. Пока идёт отправка, клик мимо окно не закрывает.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import IconCross from "../../icons/cross.jsx";
import IconSend from "../../icons/send.jsx";
import SelectionFormatBar from "../../components/selection-format-bar.jsx";
import { personLabel } from "../../person-label.js";
import { currentUser, dbKeySig } from "../../signals/auth.js";
import { contacts, profiles, ensureProfilesFetched } from "../../signals/contacts.js";
import { t, errorMessage, currentLocale } from "../../signals/i18n.js";
import { fetchProfiles } from "../../signals/transport.js";
import { pushToast } from "../../signals/toasts.js";
import { listOwnedChannels } from "../../../domain/content/channel.js";
import {
	SEND_FILL_WARN,
	captionBlocksSend,
	channelCaptionProblems,
	channelKey,
	contactCaptionProblems,
	contactKey,
	emptySendSession,
	hasSendError,
	markStatus,
	matchesQuery,
	orderedPendingIds,
	parseRecipientKey,
	setCaption,
	toggleRecipient,
} from "../../../domain/files/send-file.js";
import { sendStoredFile } from "./send-file-action.js";

function CaptionNote({ problems, kind }) {
	if (problems.tooLong) {
		return (
			<p role="alert" class="send-file-dialog__alert">
				{t(kind === "channel" ? "channel.composer.tooLongError" : "chat.window.messageTooLong", { max: problems.maxChars.toLocaleString(currentLocale.value) })}
			</p>
		);
	}
	if (problems.tooLarge) {
		return (
			<p role="alert" class="send-file-dialog__alert">
				{t(kind === "channel" ? "channel.composer.tooLargeError" : "errors.messageTooLargeForEvent")}
			</p>
		);
	}
	if (problems.fill < SEND_FILL_WARN) return null;
	return <p class="send-file-dialog__note">{t("files.sendSizeMeter", { percent: Math.floor(problems.fill * 100) })}</p>;
}

function CaptionField({ id, value, onChange, disabled, problems, kind }) {
	const ref = useRef(null);
	return (
		<div class="send-file-dialog__caption-wrap">
			<label class="visually-hidden" for={id}>
				{t("files.sendCaptionLabel")}
			</label>
			<div class="selection-format-host">
				<textarea
					id={id}
					ref={ref}
					class="send-file-dialog__caption"
					rows={4}
					value={value}
					disabled={disabled}
					autocomplete="off"
					onInput={(e) => onChange(e.currentTarget.value)}
				/>
				{!disabled && <SelectionFormatBar textareaRef={ref} value={value} onChange={onChange} />}
			</div>
			<CaptionNote problems={problems} kind={kind} />
		</div>
	);
}

function RecipientRow({ row, session, busy, attachment, onToggle, onCaption }) {
	const status = session.statuses.get(row.key);
	const sent = status?.state === "sent";
	const checked = session.selected.has(row.key);
	const caption = session.captions.get(row.key) ?? "";
	const problems = row.kind === "channel" ? channelCaptionProblems(caption, attachment) : contactCaptionProblems(caption, attachment);
	const statusLabel =
		status?.state === "waiting" ? t("files.sendStatusWaiting") : status?.state === "sent" ? t("files.sendStatusSent") : status?.state === "error" ? t("files.sendStatusError") : "";
	return (
		<li class="send-file-dialog__row">
			<div class="send-file-dialog__choice">
				<label class="send-file-dialog__choice-label">
					<input type="checkbox" checked={checked} disabled={busy || sent} onChange={() => onToggle(row.key)} />
					<span class="send-file-dialog__name">{row.name}</span>
				</label>
				{statusLabel && <span class={status?.state === "error" ? "send-file-dialog__status send-file-dialog__status--error" : "send-file-dialog__status"}>{statusLabel}</span>}
			</div>
			{checked && <CaptionField id={`send-caption-${row.key}`} kind={row.kind} value={caption} disabled={busy || sent} problems={problems} onChange={(text) => onCaption(row.key, text)} />}
			{status?.state === "error" && status.message && (
				<p role="alert" class="send-file-dialog__alert">
					{status.message}
				</p>
			)}
		</li>
	);
}

function RecipientSection({ heading, rows, ready, emptyText, query, session, busy, attachment, onToggle, onCaption }) {
	const visible = rows.filter((row) => matchesQuery(row.name, query));
	return (
		<section class="send-file-dialog__section">
			<h3 class="send-file-dialog__heading">{heading}</h3>
			{!ready ? (
				<p class="send-file-dialog__note">{t("common.loading")}</p>
			) : rows.length === 0 ? (
				<p class="send-file-dialog__note">{emptyText}</p>
			) : visible.length === 0 ? (
				<p class="send-file-dialog__note">{t("files.sendNoMatches")}</p>
			) : (
				<ul class="send-file-dialog__list">
					{visible.map((row) => (
						<RecipientRow key={row.key} row={row} session={session} busy={busy} attachment={attachment} onToggle={onToggle} onCaption={onCaption} />
					))}
				</ul>
			)}
		</section>
	);
}

export function SendFileDialog({ fileName, attachment, channels, channelsReady = true, channelsError = "", contacts: contactIds, profiles: profileMap, sendOne, onClose }) {
	const [session, setSession] = useState(emptySendSession);
	const [query, setQuery] = useState("");
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	const sessionRef = useRef(session);

	const channelRows = useMemo(
		() =>
			(channels ?? []).map((channel) => ({
				key: channelKey(channel.id),
				id: channel.id,
				kind: "channel",
				name: channel.name || channel.id,
			})),
		[channels],
	);
	const contactRows = useMemo(() => {
		const rows = (contactIds ?? []).map((pubkey) => ({
			key: contactKey(pubkey),
			id: pubkey,
			kind: "contact",
			name: personLabel(pubkey, profileMap?.[pubkey]).text,
		}));
		rows.sort((a, b) => a.name.localeCompare(b.name, currentLocale.value));
		return rows;
	}, [contactIds, profileMap]);

	function commit(next) {
		sessionRef.current = next;
		setSession(next);
	}

	function requestClose() {
		if (busyRef.current) return;
		onClose();
	}

	useEffect(() => {
		function onKey(e) {
			if (e.key !== "Escape" || busyRef.current) return;
			e.preventDefault();
			onClose();
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	function toggle(key) {
		if (busyRef.current) return;
		if (sessionRef.current.statuses.get(key)?.state === "sent") return;
		const next = toggleRecipient(sessionRef.current, key);
		sessionRef.current = next;
		setSession(next);
	}

	function onCaption(key, text) {
		const next = setCaption(sessionRef.current, key, text);
		sessionRef.current = next;
		setSession(next);
	}

	const channelIds = channelRows.map((row) => row.id);
	const contactIdList = contactRows.map((row) => row.id);
	const pending = orderedPendingIds(channelIds, contactIdList, session);
	const blocked = pending.some((key) => {
		const { kind } = parseRecipientKey(key);
		return captionBlocksSend(kind, session.captions.get(key) ?? "", attachment);
	});
	const retry = hasSendError(session);
	const submitLabel = retry ? `${t("files.sendRetry")} (${pending.length})` : t("files.sendSubmit", { count: pending.length });

	async function runSend() {
		if (busyRef.current) return;
		const current = sessionRef.current;
		const ids = orderedPendingIds(channelIds, contactIdList, current);
		if (ids.length === 0) return;
		if (ids.some((key) => captionBlocksSend(parseRecipientKey(key).kind, current.captions.get(key) ?? "", attachment))) return;
		busyRef.current = true;
		setBusy(true);
		let next = ids.reduce((acc, key) => markStatus(acc, key, "waiting"), current);
		commit(next);
		for (const key of ids) {
			const { kind, id } = parseRecipientKey(key);
			const caption = next.captions.get(key) ?? "";
			try {
				await sendOne({ kind, id, caption });
				next = markStatus(next, key, "sent");
			} catch (err) {
				next = markStatus(next, key, "error", errorMessage(err));
			}
			commit(next);
		}
		busyRef.current = false;
		setBusy(false);
		if (orderedPendingIds(channelIds, contactIdList, next).length === 0 && next.selected.size > 0) {
			pushToast({ title: t("files.sendDoneToast") });
			onClose();
		}
	}

	const title = t("files.sendDialogTitle", { name: fileName });
	return (
		<div role="dialog" aria-modal="true" aria-label={title} aria-busy={busy ? "true" : undefined} class="modal-backdrop" onClick={requestClose}>
			<div class="modal-card modal-card--wide send-file-dialog" onClick={(e) => e.stopPropagation()}>
				<div class="send-file-dialog__head">
					<h2 class="send-file-dialog__title">{title}</h2>
					<button type="button" class="icon-btn" aria-label={t("common.close")} disabled={busy} onClick={requestClose}>
						<IconCross />
					</button>
				</div>
				<div class="send-file-dialog__body">
					<p class="send-file-dialog__hint">{t("files.sendHint")}</p>
					{channelsError && (
						<p role="alert" class="send-file-dialog__alert">
							{channelsError}
						</p>
					)}
					<label class="visually-hidden" for="send-file-search">
						{t("files.sendSearchLabel")}
					</label>
					<input
						id="send-file-search"
						class="send-file-dialog__search"
						type="search"
						value={query}
						placeholder={t("files.sendSearchPlaceholder")}
						autocomplete="off"
						autoFocus
						onInput={(e) => setQuery(e.currentTarget.value)}
					/>
					<RecipientSection
						heading={t("files.sendChannelsHeading")}
						rows={channelRows}
						ready={channelsReady}
						emptyText={t("files.sendNoChannels")}
						query={query}
						session={session}
						busy={busy}
						attachment={attachment}
						onToggle={toggle}
						onCaption={onCaption}
					/>
					<RecipientSection
						heading={t("files.sendContactsHeading")}
						rows={contactRows}
						ready={true}
						emptyText={t("files.sendNoContacts")}
						query={query}
						session={session}
						busy={busy}
						attachment={attachment}
						onToggle={toggle}
						onCaption={onCaption}
					/>
				</div>
				<div class="modal-card__actions send-file-dialog__actions">
					<button type="button" class="btn btn--primary" disabled={busy || pending.length === 0 || blocked} onClick={runSend}>
						{submitLabel}
					</button>
					<button type="button" class="btn btn--secondary" disabled={busy} onClick={requestClose}>
						{t("common.cancel")}
					</button>
				</div>
			</div>
		</div>
	);
}

export function SendFileHost({ fileName, attachment, manifestDigest, onClose }) {
	const ownerPubkey = currentUser.value.id;
	const [channels, setChannels] = useState([]);
	const [channelsReady, setChannelsReady] = useState(false);
	const [channelsError, setChannelsError] = useState("");

	useEffect(() => {
		let cancel = false;
		listOwnedChannels(ownerPubkey, dbKeySig.value)
			.then((rows) => {
				if (cancel) return;
				const sorted = [...rows].sort((a, b) => (a.name || "").localeCompare(b.name || "", currentLocale.value));
				setChannels(sorted);
				setChannelsReady(true);
			})
			.catch((err) => {
				if (cancel) return;
				setChannelsError(errorMessage(err));
				setChannelsReady(true);
			});
		return () => {
			cancel = true;
		};
	}, [ownerPubkey]);

	useEffect(() => {
		ensureProfilesFetched(contacts.value, fetchProfiles).catch(() => {});
	}, [contacts.value]);

	return (
		<SendFileDialog
			fileName={fileName}
			attachment={attachment}
			channels={channels}
			channelsReady={channelsReady}
			channelsError={channelsError}
			contacts={contacts.value}
			profiles={profiles.value}
			sendOne={(target) => sendStoredFile({ ...target, attachment, manifestDigest })}
			onClose={onClose}
		/>
	);
}

// Пункт меню файла. Сам пункт решает только родитель: папке и чужой доле его нет.
export function SendFileMenuButton({ disabled, onClick }) {
	return (
		<button type="button" onClick={onClick} disabled={disabled} title={disabled ? t("files.freedFromServer") : undefined}>
			<IconSend /> {t("files.sendMenu")}
		</button>
	);
}

