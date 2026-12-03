// Диалог «Поделиться» папкой (выбор контактов) и его модальная рамка.
import { ShareProgressLine } from "../../components/access-sheet.jsx";
import { contacts, profiles } from "../../signals/contacts.js";
import { t } from "../../signals/i18n.js";

function ModalShell({ label, onClose, children }) {
	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label={label}
			onClick={onClose}
			class="modal-backdrop"
		>
			<div onClick={(e) => e.stopPropagation()} class="modal-card modal-card--wide">
				{children}
			</div>
		</div>
	);
}

// Диалог "Поделиться" (этап 53 И6, задача 6.7) — выбор контактов чекбоксами.
// share() в v0.1 производит только read-гранты (CONTRACTS.md 6.2) — второй
// уровень доступа выбирать не из чего, поэтому его в интерфейсе просто нет.
export default function ShareDialog({ folderName, busy, progress, error, selected, existing, onToggle, onSubmit, onCancel }) {
	const title = folderName ? t("files.shareDialogTitle", { name: folderName }) : t("files.shareButton");
	return (
		<ModalShell label={title} onClose={onCancel}>
			<h2>{title}</h2>
			<p style={{ color: "var(--muted)" }}>{t("files.shareDialogHint")}</p>
			{contacts.value.length === 0 ? (
				<p>{t("contacts.noContactsAtAll")}</p>
			) : (
				<ul role="list" class="stack">
					{contacts.value.map((pubkey) => (
						<li key={pubkey} class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
							<label class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
								<input type="checkbox" checked={selected.has(pubkey) || existing?.has(pubkey)} disabled={existing?.has(pubkey)} onChange={() => onToggle(pubkey)} />
								{profiles.value[pubkey]?.name || pubkey.slice(0, 16)}
							</label>
						</li>
					))}
				</ul>
			)}
			{busy && <ShareProgressLine progress={progress} />}
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
				<button class="btn btn--primary" type="button" disabled={busy || selected.size === 0} onClick={onSubmit}>
					{busy ? t("files.uploading") : t("files.shareButton")}
				</button>
				<button type="button" class="btn btn--secondary" onClick={onCancel}>
					{t("common.cancel")}
				</button>
			</div>
		</ModalShell>
	);
}
