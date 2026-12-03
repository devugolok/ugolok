import { useEffect } from "preact/hooks";
import { t } from "../signals/i18n.js";

// «Удалить контакт» — вопрос «удалить и переписку?». Три исхода: контакт и переписка,
// только контакт, отмена. Стили — .modal-* (styles/components/modal.css).
export default function RemoveContactDialog({ name, busy, onCancel, onConfirm }) {
	useEffect(() => {
		function onKeyDown(e) {
			if (e.key === "Escape") onCancel();
		}
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onCancel]);

	return (
		<div class="modal-backdrop" role="dialog" aria-modal="true" aria-label={t("contacts.removeDialog.title", { name })} onClick={onCancel}>
			<div class="modal-card" onClick={(e) => e.stopPropagation()}>
				<h2>{t("contacts.removeDialog.title", { name })}</h2>
				<p class="modal-card__body">{t("contacts.removeDialog.body")}</p>
				<div class="modal-card__actions">
					<button type="button" class="btn btn--danger-solid" disabled={busy} onClick={() => onConfirm(true)}>
						{t("contacts.removeDialog.withChat")}
					</button>
					<button type="button" class="btn btn--danger" disabled={busy} onClick={() => onConfirm(false)}>
						{t("contacts.removeDialog.contactOnly")}
					</button>
					<button type="button" class="btn btn--secondary" onClick={onCancel}>
						{t("common.cancel")}
					</button>
				</div>
			</div>
		</div>
	);
}
