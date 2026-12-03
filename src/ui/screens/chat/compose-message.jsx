// «Написать» новому адресату: выбор контакта и первое сообщение.
import { useState, useEffect, useRef } from "preact/hooks";
import { personLabel } from "../../person-label.js";
import { notifyConnectionTrouble } from "../../signals/connection-notice.js";
import { ensureConnected, publishToContact, fetchProfiles, fetchDeviceKeyPackages, refreshGroupMessageSubscription, nextLamportTick } from "../../signals/transport.js";
import { contacts, profiles, refreshAll, refreshProfiles } from "../../signals/contacts.js";
import IconSend from "../../icons/send.jsx";
import IconArrowLeft from "../../icons/arrow-left.jsx";
import { sendChatMessageAction } from "../../signals/chats.js";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "../../../domain/files/attachment-validation.js";
import AttachmentTray from "../../components/media/attachment-tray.jsx";
import { useAttachmentTray } from "../../hooks/use-attachment-tray.js";
import Screen from "../../components/screen.jsx";
import { t, errorMessage } from "../../signals/i18n.js";
import SelectionFormatBar from "../../components/selection-format-bar.jsx";
import { isComposeSubmitKey } from "../../hooks/compose-submit-key.js";
import { desktopShell } from "../../signals/shell-layout.js";
import { MAX_MESSAGE_LENGTH } from "./message-limits.js";

export default function ComposeMessage({ ownerPubkey, privKey, dbKey, onCancel, onSent }) {
	const [to, setTo] = useState("");
	const [text, setText] = useState("");
	const tray = useAttachmentTray({ maxItems: MAX_ATTACHMENTS_PER_MESSAGE });
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	const composeTextareaRef = useRef(null);
	const captionRef = useRef(null);

	useEffect(() => {
		// Тот же приём, что в contacts.jsx: сначала пересчёт из уже загруженной
		// (с прошлого захода) Map, затем — свежие данные после подключения, чтобы
		// datalist "Кому" не оставался пустым, если пользователь попал в
		// "Сообщения" напрямую, минуя "Контакты" в этой сессии.
		refreshAll();
		ensureConnected(ownerPubkey, privKey, dbKey)
			.then(async () => {
				refreshAll();
				await refreshProfiles(contacts.value, fetchProfiles).catch(() => {});
			})
			.catch(() => notifyConnectionTrouble());
	}, [ownerPubkey]);

	function handleFilesSelected(e) {
		// FileList — живая ссылка на список инпута: addFiles() должен уйти
		// ДО обнуления value (см. тот же комментарий в ChatWindow).
		const files = e.currentTarget.files;
		if (!files || files.length === 0) return;
		tray.addFiles(files);
		e.currentTarget.value = "";
	}

	function resolveRecipient() {
		const trimmed = to.trim();
		return contacts.value.includes(trimmed) ? trimmed : null;
	}

	async function handleSend(e) {
		e.preventDefault();
		if (busyRef.current) return;
		const recipient = resolveRecipient();
		if (!recipient) {
			setError(t("chat.list.composeInvalidRecipient"));
			return;
		}
		if (text.length === 0 && tray.items.length === 0) return;
		if (tray.items.some((item) => item.error)) return;
		if (text.length > MAX_MESSAGE_LENGTH) {
			setError(t("chat.window.messageTooLong", { max: MAX_MESSAGE_LENGTH }));
			return;
		}
		busyRef.current = true;
		setError("");
		setBusy(true);
		try {
			const attachments = tray.items.length > 0 ? await tray.uploadAll(privKey, undefined, { journal: { purpose: "dm", target: recipient } }) : undefined;
			await ensureConnected(ownerPubkey, privKey, dbKey);
			const publishToRecipient = (event) => publishToContact(event, recipient);
			const lamportTs = await nextLamportTick(ownerPubkey);
			await sendChatMessageAction(ownerPubkey, privKey, dbKey, recipient, text, lamportTs, publishToRecipient, fetchDeviceKeyPackages, refreshGroupMessageSubscription, attachments);
			onSent(recipient);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	}

	return (
		<Screen
			title={t("chat.list.composeTitle")}
			actions={
				!desktopShell.value && (
					<button class="btn btn--quiet" type="button" onClick={onCancel}>
						<IconArrowLeft /> {t("chat.list.backToChatsButton")}
					</button>
				)
			}
		>
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			<form class="stack compose-message" style={{ "--gap": "var(--space-s)" }} onSubmit={handleSend}>
				<label class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<span>{t("chat.list.toLabel")}</span>
					<input list="compose-to-contacts" id="contacts" name="contacts-list" value={to} onInput={(e) => setTo(e.currentTarget.value)} autocomplete="off" />
					<datalist id="compose-to-contacts">
						{contacts.value.map((pk) => (
							<option key={pk} value={pk}>
								{personLabel(pk, profiles.value[pk]).text}
							</option>
						))}
					</datalist>
				</label>
				{tray.items.length === 0 && (
					<label class="stack" style={{ "--gap": "var(--space-3xs)" }}>
						<span>{t("chat.window.messageLabel")}</span>
						<span class="selection-format-host">
							<textarea ref={composeTextareaRef} value={text} maxLength={MAX_MESSAGE_LENGTH} onInput={(e) => setText(e.currentTarget.value)} rows={5} />
							<SelectionFormatBar textareaRef={composeTextareaRef} value={text} onChange={setText} />
						</span>
					</label>
				)}
				<label class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<span>{t("chat.list.attachmentsLabel")}</span>
					<input type="file" multiple onChange={handleFilesSelected} disabled={busy} />
				</label>
				{(tray.items.length > 0 || tray.errors.length > 0) && (
					<AttachmentTray
						items={tray.items}
						errors={tray.errors}
						onRemove={tray.remove}
						layout={tray.layout}
						onLayoutChange={tray.setLayout}
						caption={text}
						onCaptionChange={setText}
						captionMaxLength={MAX_MESSAGE_LENGTH}
						captionRef={captionRef}
						captionDisabled={busy}
						onCaptionKeyDown={(e) => {
							if (!isComposeSubmitKey(e)) return;
							e.preventDefault();
							handleSend(e);
						}}
					/>
				)}
				{tray.items.length > 0 && <SelectionFormatBar key="caption" textareaRef={captionRef} value={text} onChange={setText} />}
				<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
					<button class="btn btn--secondary" type="button" onClick={onCancel} disabled={busy}>
						{t("common.cancel")}
					</button>
					<button class="btn btn--primary"
						type="submit"
						disabled={busy || (text.length === 0 && tray.items.length === 0) || tray.items.some((item) => item.error)}
					>
						<IconSend /> {t("common.send")}
					</button>
				</div>
			</form>
		</Screen>
	);
}
