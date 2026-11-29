// Вход в приложение после расшифровки ключа: сессия, «запомнить аккаунт», push,
// тема аккаунта до навигации, предложение «звонок разблокирует». Вынесено из
// screens/unlock/index.jsx (2026-10-22) — состояния экрана не трогает.
import { recordLastUnlock } from "../../../core/crypto/keystore.js";
import { saveUnlockSession } from "../../../core/crypto/unlock-session.js";
import { t } from "../../signals/i18n.js";
import { navigate } from "../../router.js";
import { login, setRememberedAccountId, dbKeySig } from "../../signals/auth.js";
import { syncPushOnLogin } from "../../../domain/push/registration.js";
import { syncWebhookOnLogin } from "../../../domain/push/webhook.js";
import { getPlatform } from "../../../platform/index.js";
import { offerCallUnlockEnrollment, warmCallMicrophone, bytesToB64, shouldArmAutoAnswer } from "../../../domain/auth/call-unlock.js";
import { armIncomingAutoAnswer } from "../../signals/call.js";
import { pushToast } from "../../signals/toasts.js";
import { loadUiSettings } from "../../../domain/settings/ui-settings.js";
import { applyCustomPalette } from "../../theme/palette-apply.js";
import { applyUiScale } from "../../theme/ui-scale.js";
import { applyThemeMode } from "../../theme/theme-mode.js";
import { landOnSessionHome, resetSessionHomeLanding, setHomeNavigationHold } from "../../signals/session-home.js";

export async function enterApp(id, loginName, key, { fromCall = false, resume = false } = {}) {
	login(id, loginName, key);
	setRememberedAccountId(id);
	// Только браузер: в приложении процесс и так держит ключ, на диск его не кладём.
	if (typeof __TARGET__ !== "undefined" && __TARGET__ === "web") {
		saveUnlockSession(id, loginName, key).catch(() => {});
	}
	try {
		const note = getPlatform().push.noteSession;
		if (typeof note === "function") note({ unlocked: true });
	} catch {
		// веб и desktop не держат нативный сеанс
	}
	// До первого await: иначе соединение успевает поймать offer раньше окна.
	// fromCall здесь значит «человек нажал Принять», не «приложение открылось».
	if (shouldArmAutoAnswer({ accepted: fromCall === true, declined: false })) armIncomingAutoAnswer();
	else if (!fromCall && !resume) getPlatform().callVault.setOverLockScreen(false).catch(() => {});
	recordLastUnlock(id).catch(() => {});
	// Э-PUSH П3.2 — продление регистрации. Не блокирует вход.
	syncPushOnLogin(id, key, dbKeySig.value).catch(() => {});
	// notify-webhook — продление вебхука (90 дней на мосту) раз в неделю при входе.
	syncWebhookOnLogin(id, key, dbKeySig.value).catch(() => {});
	// Тема и домашняя страница этого аккаунта до навигации, иначе на секунду
	// вспыхивает дефолт (чаты). «Принять» звонок домашнюю не открывает.
	resetSessionHomeLanding();
	setHomeNavigationHold(fromCall === true);
	try {
		const loaded = await loadUiSettings(id, dbKeySig.value);
		applyCustomPalette(loaded.customPalette);
		applyUiScale(loaded.uiScale);
		applyThemeMode(loaded.themeMode);
		await landOnSessionHome(id, dbKeySig.value, loaded, { force: !resume && fromCall !== true, navigate: fromCall !== true });
	} catch {
		// MainShell применит настройки ещё раз на mount
	} finally {
		setHomeNavigationHold(false);
	}
	if (!resume) navigate("/main");
	if (!fromCall && !resume) {
		const vault = getPlatform().callVault;
		offerCallUnlockEnrollment(id, key, {
			vault,
			prompt: {
				title: t("settings.pushBackground.callUnlockEnrollTitle"),
				subtitle: t("settings.pushBackground.callUnlockEnrollSubtitle"),
				cancel: t("common.cancel"),
			},
		}).then((ok) => {
			if (ok) return warmCallMicrophone();
		}).catch(() => {
			pushToast({ title: t("settings.pushBackground.actionError") });
		});
		// Старый сейф v1 на закрытом экране после пальца просит пароль телефона.
		// При обычном входе перекладываем ключ в v2. Во время звонка не спрашиваем:
		// второй диалог перехватил бы ответ.
		if (typeof vault.migrate === "function") {
			vault.status(id).then((status) => {
				if (!status?.legacy) return;
				return vault.migrate({
					accountId: id,
					privKeyB64: bytesToB64(key),
					title: t("settings.pushBackground.callUnlockEnrollTitle"),
					subtitle: t("settings.pushBackground.callUnlockEnrollSubtitle"),
					cancel: t("common.cancel"),
				});
			}).catch(() => {});
		}
	}
}

// Повторный заход в браузер: ключ уже поднят из IndexedDB. Тот же вход, что
// enterApp, но без navigate (в адресе может быть приглашение в комнату) и без
// повторного вопроса «звонок разблокирует».
export function resumeApp(id, loginName, key) {
	return enterApp(id, loginName, key, { resume: true });
}
