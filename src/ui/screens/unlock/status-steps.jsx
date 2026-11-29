// Стартовый экран, служебные шаги: проверка локальной базы и «база не открылась».
import { t } from "../../signals/i18n.js";

export function LoadingStep() {
	return (
		<main class="center stack" style={{ "--measure": "44rem", paddingInline: "var(--space-m)", "--gap": "var(--space-m)" }}>
			<header class="stack" style={{ "--gap": "var(--space-m)" }}>
				<p class="eyebrow">{t("app.name")}</p>
				<h1>{t("app.name")}</h1>
			</header>
			<p style={{ color: "var(--muted)" }}>{t("unlock.checking")}</p>
		</main>
	);
}

export function DbErrorStep({ dbErrorIncompatible, handleResetDatabase }) {
	return (
		<main class="center stack" style={{ "--measure": "44rem", paddingInline: "var(--space-m)", "--gap": "var(--space-m)" }}>
			<header class="stack" style={{ "--gap": "var(--space-m)" }}>
				<p class="eyebrow">{t("app.name")}</p>
				<h1>{t("app.name")}</h1>
			</header>
			<div class="stack" style={{ "--gap": "var(--space-m)" }}>
				<p role="alert" style={{ color: "var(--bad)" }}>
					{t(dbErrorIncompatible ? "unlock.dbError.message" : "unlock.dbError.messageOther")}
				</p>
				{!dbErrorIncompatible && (
					<button type="button" class="btn btn--primary self-start" onClick={() => location.reload()}>
						{t("unlock.dbError.retryButton")}
					</button>
				)}
				<p style={{ color: "var(--muted)" }}>
					{t("unlock.dbError.warning")}
				</p>
				<button type="button" class="btn btn--danger self-start" onClick={handleResetDatabase}>
					{t("unlock.dbError.resetButton")}
				</button>
			</div>
		</main>
	);
}
