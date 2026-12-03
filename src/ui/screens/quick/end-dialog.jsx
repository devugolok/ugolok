import { t } from "../../signals/i18n.js";

// Часть экрана Quick Connect (см. index.jsx) — вынесено при разбиении quick.jsx на папку, без изменения поведения.

// Подтверждение «Завершить разговор?» (нативный <dialog>, открывает index.jsx через dialogRef).
export default function EndDialog({ dialogRef, onExit }) {
	return (
		<dialog
			ref={dialogRef}
			class="quick-end-dialog"
			aria-labelledby="quick-end-title"
			onClick={(e) => {
				// Клик по затемнению вокруг окна — как «Остаться».
				if (e.target === e.currentTarget) e.currentTarget.close();
			}}
		>
			<div class="stack box" style={{ "--gap": "var(--space-s)", "--pad": "var(--space-m)", "--align": "stretch" }}>
				<h2 id="quick-end-title">{t("quick.room.endConfirmTitle")}</h2>
				<p>{t("quick.room.endConfirmText")}</p>
				<div class="quick-end-dialog__actions bar" style={{ "--gap": "var(--space-xs)", "--align": "center" }}>
					<button type="button" class="btn btn--danger-solid" onClick={() => {
						dialogRef.current?.close();
						onExit?.();
					}}>
						{t("quick.room.endConfirmYes")}
					</button>
					<button type="button" class="btn btn--secondary" autofocus onClick={() => dialogRef.current?.close()}>
						{t("quick.room.endConfirmStay")}
					</button>
				</div>
			</div>
		</dialog>
	);
}
