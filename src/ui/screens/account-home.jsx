// NAY-156. Мобильный раздел «Настройки»: то же, что было в модалке аккаунта
// (аватар, имя, био, меню), плюс поиск и журнал с верхней плашки.
// Пункты меню уходят в уже существующие разделы. Окна здесь нет.
import Screen from "../components/screen.jsx";
import { AccountBody } from "../components/account-menu.jsx";
import { t } from "../signals/i18n.js";

export default function AccountHome({ themeMode, onToggleTheme }) {
	return (
		<Screen title={t("nav.settings")}>
			<div class="account-sheet account-sheet--page">
				<AccountBody themeMode={themeMode} onToggleTheme={onToggleTheme} plaque />
			</div>
		</Screen>
	);
}
