import { ensureProfilesFetched } from "../contacts.js";
import { fetchProfiles } from "./queries.js";
import { usernameFor } from "./notify-text.js";
import { loadUiSettings } from "../../../domain/settings/ui-settings.js";
import { notifyAndLog } from "../../../domain/notifications/journal.js";
import { navigateFromNotification } from "../notification-nav.js";
import { t } from "../i18n.js";

// Гранты, созданные давно, приходят при первом входе на новом устройстве вместе с остальной историей:
// про них не «всплываем» (лавина тостов), показываем только свежие.
export const SHARE_NOTIFY_MAX_AGE_S = 7 * 24 * 3600;

// Мне открыли общую папку: запись в журнале (значок «Файлы», точка непрочитанного в меню),
// тост/звук по настройкам. Раньше папка просто появлялась в «Файлах» — узнать о ней можно было,
// только зайдя туда.
export async function notifyShareReceived(ownerPubkey, dbKey, grantEvent, mounted, { backend, fetch = fetchProfiles, nowSec = Math.floor(Date.now() / 1000) } = {}) {
	if (nowSec - grantEvent.created_at > SHARE_NOTIFY_MAX_AGE_S) return "skipped";
	await ensureProfilesFetched([grantEvent.pubkey], fetch).catch(() => {});
	const settings = await loadUiSettings(ownerPubkey, dbKey);
	const titleKey = "journal.sharedFolderTitle";
	const bodyKey = "journal.sharedFolderBody";
	const titleParams = { folder: mounted.name };
	const bodyParams = { username: usernameFor(grantEvent.pubkey) };
	const navTarget = { screen: "files" };
	return notifyAndLog(
		ownerPubkey,
		dbKey,
		settings,
		"files",
		null,
		{
			title: t(titleKey, titleParams),
			body: t(bodyKey, bodyParams),
			titleKey,
			titleParams,
			bodyKey,
			bodyParams,
			navTarget,
			onClick: () => navigateFromNotification(navTarget),
			occurredAt: grantEvent.created_at * 1000,
		},
		undefined,
		backend,
	);
}
