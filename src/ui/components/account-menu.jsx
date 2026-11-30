import { useState, useEffect } from "preact/hooks";
import { npubEncode } from "nostr-tools/nip19";
import { currentUser, lock } from "../signals/auth.js";
import { profileActivity } from "../signals/profile.js";
import { getProfile } from "../../core/crypto/keystore.js";
import { resolveEffectiveTheme } from "../theme/theme-mode.js";
import { pushToast } from "../signals/toasts.js";
import { roomsScreenActive, roomsMinimized } from "../signals/rooms.js";
import { activeRoomSummary } from "../screens/quick/index.jsx";
import { goTo, openChannel } from "../signals/place.js";
import { db } from "../../core/store/database.js";
import { islandAdminPubkey, problemsChannelId } from "../../domain/content/problems-channel.js";
import Avatar from "./avatar.jsx";
import IconGear from "../icons/gear.jsx";
import IconSun from "../icons/sun.jsx";
import IconMoon from "../icons/moon.jsx";
import IconLockClosed from "../icons/lock-closed.jsx";
import IconHelpCircle from "../icons/help-circle.jsx";
import IconActivityLog from "../icons/activity-log.jsx";
import IconCopy from "../icons/copy.jsx";
import IconLightning from "../icons/lightning.jsx";
import IconWarning from "../icons/warning.jsx";
import IconExit from "../icons/exit.jsx";
import IconCross from "../icons/cross.jsx";
import { t } from "../signals/i18n.js";

function MenuRow({ icon: Icon, label, hint, live, onClick }) {
	return (
		<button type="button" class="nav-item" onClick={onClick}>
			<Icon class="icon nav-item__icon" aria-hidden="true" />
			<span class="nav-item__text">
				<span class="nav-item__label">{label}</span>
				{hint && <small class="t-hint">{hint}</small>}
			</span>
			{live && <span class="dot dot--good nav-item__live" aria-hidden="true" />}
		</button>
	);
}

export default function AccountMenu({ open, onClose, themeMode, onToggleTheme }) {
	const id = currentUser.value.id;
	const login = currentUser.value.login;
	const [avatar, setAvatar] = useState("");
	const [avatarUrl, setAvatarUrl] = useState("");
	const [bio, setBio] = useState("");

	useEffect(() => {
		if (!open) return undefined;
		let cancelled = false;
		getProfile(id).then((profile) => {
			if (cancelled) return;
			setAvatar(profile.avatar);
			setAvatarUrl(profile.avatarUrl);
			setBio(profile.bio);
		});
		return () => {
			cancelled = true;
		};
	}, [open, id, profileActivity.value]);

	useEffect(() => {
		if (!open) return undefined;
		function onKey(e) {
			if (e.key === "Escape") onClose();
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, onClose]);

	if (!open) return null;

	function go(kind) {
		goTo({ kind });
		onClose();
	}

	async function openProblems() {
		onClose();
		const admin = islandAdminPubkey();
		const owner = currentUser.value?.id;
		if (admin && owner) {
			try {
				const channelId = problemsChannelId(admin);
				const row = await db.table("channels").get([owner, channelId]);
				if (row) {
					openChannel(channelId);
					return;
				}
			} catch {
				// База недоступна — остаётся заглушка, не пустой экран канала.
			}
		}
		goTo({ kind: "problems" });
	}

	async function handleCopyKey() {
		try {
			await navigator.clipboard.writeText(npubEncode(id));
			pushToast({ title: t("account.keyCopied") });
		} catch {
			pushToast({ title: t("account.keyCopyFailed") });
		}
	}

	const active = roomsScreenActive.value;
	const minimized = roomsMinimized.value;
	const summary = activeRoomSummary.value;
	let quickHint;
	if (summary) quickHint = t("quick.room.participantsTitle", { count: summary.count });
	else if (active && minimized) quickHint = t("shell.quickConnectActiveHint");
	else quickHint = t("shell.quickConnectHint");

	function handleQuick() {
		if (active) roomsMinimized.value = false;
		else {
			roomsScreenActive.value = true;
			roomsMinimized.value = false;
		}
		onClose();
	}

	const photo = avatar || avatarUrl;

	return (
		<div class="modal-backdrop" role="dialog" aria-modal="true" aria-label={t("sidebarCard.accountMenuAria")} onClick={onClose}>
			<div class="modal-card account-sheet" onClick={(e) => e.stopPropagation()}>
				<button type="button" class="icon-btn account-sheet__close" aria-label={t("common.close")} onClick={onClose}>
					<IconCross />
				</button>
				<div class="account-sheet__hero">
					<Avatar src={photo} name={login || id} class="account-sheet__avatar" />
				</div>
				<div class="account-sheet__body">
				<div class="account-sheet__card">
					<button type="button" class="account-sheet__name" onClick={() => go("profile")}>
						<span class="account-sheet__login">{login || id.slice(0, 16) + "…"}</span>
						<span class="account-sheet__edit">{t("shell.editProfile")}</span>
					</button>
					{bio && (
						<p class="account-bio truncate" title={bio}>
							{bio}
						</p>
					)}
					<button type="button" class="drawer-copy" onClick={handleCopyKey}>
						<IconCopy /> {t("shell.copyAddress")}
					</button>
				</div>

				<p class="drawer-section">{t("shell.sectionAccount")}</p>
				<ul class="stack" style={{ "--gap": "1px" }}>
					<li>
						<MenuRow icon={IconGear} label={t("sidebarCard.menuSettings")} onClick={() => go("settings")} />
					</li>
					<li>
						<MenuRow
							icon={resolveEffectiveTheme(themeMode) === "dark" ? IconSun : IconMoon}
							label={t("sidebarCard.menuTheme")}
							hint={resolveEffectiveTheme(themeMode) === "dark" ? t("themeStatus.dark") : t("themeStatus.light")}
							onClick={onToggleTheme}
						/>
					</li>
					<li>
						<MenuRow icon={IconLockClosed} label={t("sidebarCard.menuMnemonic")} onClick={() => go("security")} />
					</li>
					<li>
						<MenuRow icon={IconActivityLog} label={t("sidebarCard.menuDiagnostics")} onClick={() => go("diagnostics")} />
					</li>
				</ul>

				<p class="drawer-section">{t("shell.sectionHelpChats")}</p>
				<ul class="stack" style={{ "--gap": "1px" }}>
					<li>
						<MenuRow icon={IconHelpCircle} label={t("sidebarCard.menuHelp")} onClick={() => go("help")} />
					</li>
					<li>
						<MenuRow icon={IconLightning} label={summary?.name || t("shell.quickConnect")} hint={quickHint} live={active} onClick={handleQuick} />
					</li>
					<li>
						<MenuRow icon={IconWarning} label={t("shell.navProblems")} onClick={openProblems} />
					</li>
				</ul>

				<button type="button" class="btn btn--secondary btn-block sidebar-logout-link" onClick={lock}>
					<IconExit aria-hidden="true" /> {t("shell.logout")}
				</button>
				</div>
			</div>
		</div>
	);
}
