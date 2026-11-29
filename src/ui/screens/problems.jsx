import Screen from "../components/screen.jsx";
import { t } from "../signals/i18n.js";

// NAY-107: пункт меню есть, канала ещё нет (NAY-109). Честная заглушка,
// не рабочая страница и не «экран в разработке» без объяснения.
export default function Problems() {
	return (
		<Screen title={t("shell.navProblems")}>
			<div class="stack" style={{ "--gap": "var(--space-s)", "--measure": "40rem" }}>
				<p class="t-title">{t("shell.problemsTitle")}</p>
				<p class="t-body">{t("shell.problemsBody")}</p>
			</div>
		</Screen>
	);
}
