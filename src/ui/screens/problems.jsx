import { useEffect, useState } from "preact/hooks";
import Screen from "../components/screen.jsx";
import { t } from "../signals/i18n.js";
import { currentUser } from "../signals/auth.js";
import { messagingActivity } from "../signals/chats.js";
import { openChannel } from "../signals/place.js";
import { db } from "../../core/store/database.js";
import { islandAdminPubkey, problemsChannelId } from "../../domain/content/problems-channel.js";

// NAY-107 оставил честную заглушку. NAY-109: если канал уже есть локально,
// открываем его. Пока доступа нет — говорим об этом, а не «экран в разработке».
export default function Problems() {
	const admin = islandAdminPubkey();
	const owner = currentUser.value?.id;
	const tick = messagingActivity.value;
	const [pending, setPending] = useState(Boolean(admin));

	useEffect(() => {
		if (!admin || !owner) {
			setPending(false);
			return undefined;
		}
		let cancelled = false;
		const channelId = problemsChannelId(admin);
		db.table("channels")
			.get([owner, channelId])
			.then((row) => {
				if (cancelled) return;
				if (row) openChannel(channelId);
				else setPending(true);
			})
			.catch(() => {
				if (!cancelled) setPending(true);
			});
		return () => {
			cancelled = true;
		};
	}, [admin, owner, tick]);

	return (
		<Screen title={t("shell.navProblems")}>
			<div class="stack" style={{ "--gap": "var(--space-s)", "--measure": "40rem" }}>
				<p class="t-title">{t(pending ? "shell.problemsPendingTitle" : "shell.problemsTitle")}</p>
				<p class="t-body">{t(pending ? "shell.problemsPendingBody" : "shell.problemsBody")}</p>
			</div>
		</Screen>
	);
}
