import { useState, useEffect, useId } from "preact/hooks";
import CountBadge from "./count-badge.jsx";
import Avatar from "./avatar.jsx";
import { currentUser, dbKeySig } from "../signals/auth.js";
import { incomingRequests, discoveryProfiles } from "../signals/contacts.js";
import { place, openChat, openSearch, closeSearch, goTo } from "../signals/place.js";
import { desktopShell } from "../signals/shell-layout.js";
import { listSubscribedChannels } from "../../domain/content/channel.js";
import { messagingActivity } from "../signals/chats.js";
import { unreadMessagesCount, unreadSubscribedChannelsCount, refreshUnreadMessagesCount, refreshUnreadChannelsCount } from "../signals/notifications.js";
import { getProfile } from "../../core/crypto/keystore.js";
import { profileActivity } from "../signals/profile.js";
import IconChatBubble from "../icons/chat-bubble.jsx";
import IconHash from "../icons/hash.jsx";
import IconPerson from "../icons/person.jsx";
import IconPersonAdd from "../icons/person-add.jsx";
import IconFolder from "../icons/folder.jsx";
import IconGear from "../icons/gear.jsx";
import IconBookmark from "../icons/bookmark.jsx";
import IconWave from "../icons/wave.jsx";
import IconDotsHorizontal from "../icons/dots-horizontal.jsx";
import IconMagnifyingGlass from "../icons/magnifying-glass.jsx";
import IconBell from "../icons/bell.jsx";
import IconBellFill from "../icons/bell-fill.jsx";
import IconArrowLeft from "../icons/arrow-left.jsx";
import BrandMark from "../icons/brand-mark.jsx";
import { APP_VERSION } from "../../config.js";
import { t } from "../signals/i18n.js";

function NavLink({ icon: Icon, label, active, badge = 0, live = false, onClick }) {
	return (
		<button type="button" class={live ? "nav-item nav-item--live" : "nav-item"} aria-current={active ? "page" : undefined} onClick={onClick}>
			<Icon class="icon nav-item__icon" aria-hidden="true" />
			<span class="nav-item__text">
				<span class="nav-item__label">{label}</span>
			</span>
			{live && <span class="dot dot--good nav-item__live" aria-hidden="true" />}
			<CountBadge count={badge} />
		</button>
	);
}

function requestsActive() {
	return place.value.kind === "people" && place.value.section === "requests";
}

export function useSubscribedChannels() {
	const ownerPubkey = currentUser.value.id;
	const dbKey = dbKeySig.value;
	const [items, setItems] = useState([]);

	useEffect(() => {
		let cancelled = false;
		listSubscribedChannels(ownerPubkey, dbKey)
			.then((list) => {
				if (!cancelled) setItems(list);
			})
			.catch(() => {
				if (!cancelled) setItems([]);
			});
		refreshUnreadMessagesCount(ownerPubkey).catch(() => {});
		refreshUnreadChannelsCount(ownerPubkey, dbKey).catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [ownerPubkey, dbKey, messagingActivity.value]);

	return items;
}

function SearchField({ id, query, setQuery, autoFocus }) {
	function handleSearchKeyDown(e) {
		if (e.key !== "Enter") return;
		const trimmed = query.trim();
		if (trimmed) openSearch(trimmed);
	}

	useEffect(() => {
		if (place.value.kind === "search") setQuery(place.value.query);
	}, [place.value.kind, place.value.kind === "search" ? place.value.query : null]);

	return (
		<div class="search">
			<IconMagnifyingGlass aria-hidden="true" />
			<input
				id={id}
				type="search"
				class="search__input"
				placeholder={t("shell.searchPlaceholder")}
				value={query}
				onInput={(e) => setQuery(e.currentTarget.value)}
				onKeyDown={handleSearchKeyDown}
				autoFocus={autoFocus}
			/>
		</div>
	);
}

export function DesktopNav({ subscribed }) {
	const hasSubs = subscribed.length > 0;
	return (
		<aside class="shell-desk" aria-label={t("shell.sidebarAriaLabel")}>
			<nav class="drawer-nav stack grow scroller" aria-label={t("shell.navAriaLabel")} style={{ "--gap": "var(--space-2xs)" }}>
				<NavLink icon={IconChatBubble} label={t("shell.navChats")} active={place.value.kind === "chat"} badge={unreadMessagesCount} onClick={() => openChat(null)} />
				<NavLink icon={IconHash} label={t("nav.channels")} active={place.value.kind === "channels" || place.value.kind === "channel"} onClick={() => goTo({ kind: "channels" })} />
				<NavLink icon={IconPerson} label={t("nav.contacts")} active={place.value.kind === "people" && !requestsActive()} onClick={() => goTo({ kind: "people" })} />
				<NavLink
					icon={IconPersonAdd}
					label={t("shell.navRequests")}
					active={requestsActive()}
					badge={incomingRequests.value.length}
					onClick={() => goTo({ kind: "people", section: "requests" })}
				/>
				<NavLink icon={IconFolder} label={t("nav.files")} active={place.value.kind === "storage"} onClick={() => goTo({ kind: "storage" })} />
				{hasSubs && (
					<NavLink
						icon={IconBookmark}
						label={t("shell.subscriptionsGroupHeading")}
						active={place.value.kind === "subscriptions"}
						badge={unreadSubscribedChannelsCount}
						onClick={() => goTo({ kind: "subscriptions" })}
					/>
				)}
				<NavLink icon={IconWave} label={t("shell.discoverHeading")} active={place.value.kind === "discovery"} onClick={() => goTo({ kind: "discovery" })} />
				<p class="shell-desk__mark">
					<BrandMark class="shell-desk__mark-logo" />
					<span>{t("app.name")}</span>
					<span>{APP_VERSION}</span>
					<span>{new Date().getFullYear()}</span>
				</p>
			</nav>
		</aside>
	);
}

export function DesktopTopbar({ unreadJournalCount, onOpenMenu }) {
	const searchId = useId();
	const [query, setQuery] = useState("");
	const ownerPubkey = currentUser.value.id;
	const [avatar, setAvatar] = useState("");
	const [name, setName] = useState("");
	const [nick, setNick] = useState("");
	const [bio, setBio] = useState("");

	useEffect(() => {
		let cancelled = false;
		getProfile(ownerPubkey)
			.then((profile) => {
				if (cancelled) return;
				const login = profile.login || currentUser.value.login || "";
				setAvatar(profile.avatar || profile.avatarUrl);
				setName(login || ownerPubkey);
				setNick(login);
				setBio((profile.bio || "").trim());
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [ownerPubkey, profileActivity.value]);

	const Bell = unreadJournalCount > 0 ? IconBellFill : IconBell;

	return (
		<div class="shell-desk-top bar" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
			<label class="visually-hidden" for={searchId}>
				{t("shell.searchLabel")}
			</label>
			<div class="grow">
				<SearchField id={searchId} query={query} setQuery={setQuery} />
			</div>
			<button type="button" class="icon-btn" aria-label={t("nav.journal")} onClick={() => goTo({ kind: "journal" })}>
				<Bell />
				<CountBadge count={unreadJournalCount} class="badge shell-head__badge" />
			</button>
			<button type="button" class="shell-head__me" aria-label={t("shell.openMenu")} onClick={onOpenMenu}>
				<Avatar src={avatar} name={name} size="s" preview={false} />
				{(nick || bio) && (
					<span class="shell-head__id">
						{nick && <span class="shell-head__name">{nick}</span>}
						{bio && <span class="shell-head__bio">{bio}</span>}
					</span>
				)}
			</button>
		</div>
	);
}

// «Подписки (N) / Кто здесь (M) / Ещё». Вторая полоса там, откуда эти экраны
// открывают: контакты, каналы, сами подписки и «Кто здесь».
// На чатах и файлах полосы нет. На десктопе те же пункты в боковой колонке.
export function ShellReel({ onMore }) {
	const subscribed = useSubscribedChannels();
	const hasSubs = subscribed.length > 0;
	const here = discoveryProfiles.value.length;
	return (
		<nav class="shell-reel" aria-label={t("shell.reelAria")}>
			<div class="reel" style={{ "--gap": "var(--space-2xs)" }}>
				{hasSubs && (
					<button
						type="button"
						class="shell-reel__item"
						aria-current={place.value.kind === "subscriptions" ? "page" : undefined}
						onClick={() => goTo({ kind: "subscriptions" })}
					>
						<IconBookmark class="icon" aria-hidden="true" />
						{t("shell.subscriptionsGroupHeading")} ({subscribed.length})
					</button>
				)}
				<button
					type="button"
					class="shell-reel__item"
					aria-current={place.value.kind === "discovery" ? "page" : undefined}
					onClick={() => goTo({ kind: "discovery" })}
				>
					<IconWave class="icon" aria-hidden="true" />
					{t("shell.discoverHeading")} ({here})
				</button>
				<button type="button" class="shell-reel__item" onClick={onMore}>
					<IconDotsHorizontal class="icon" aria-hidden="true" />
					{t("shell.sectionMore")}
				</button>
			</div>
		</nav>
	);
}

// undefined на десктопе, чтобы шапка не рисовала пустую полосу.
export function mobileSectionReel() {
	if (desktopShell.value) return undefined;
	// «Ещё» открывает тот же раздел, что нижняя кнопка «Настройки».
	// Модалки аккаунта на мобиле больше нет.
	return <ShellReel onMore={() => goTo({ kind: "account" })} />;
}

// Плашки профиля на мобиле нет (NAY-156): аватар, ник, био и колокольчик
// открываются из «Настроек». Здесь остаётся только поле глобального поиска,
// и только когда оно уже открыто — чтобы уточнить запрос. Войти в поиск
// можно с экрана настроек, не из шапки раздела.
export function MobileChrome({ chromeHidden, searchOpen, setSearchOpen }) {
	const searchId = useId();
	const [query, setQuery] = useState("");

	useEffect(() => {
		if (place.value.kind === "search") setSearchOpen(true);
	}, [place.value.kind]);

	function closeSheet() {
		setSearchOpen(false);
		if (place.value.kind === "search") closeSearch();
		setQuery("");
	}

	if (!searchOpen) return null;

	const tuck = chromeHidden ? " shell-chrome--tuck" : "";
	return (
		<div class={`shell-mobile${tuck}`}>
			<div class="shell-mobile__clip">
				<div class="search-sheet bar" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
					<button type="button" class="icon-btn" aria-label={t("shell.searchBackAria")} onClick={closeSheet}>
						<IconArrowLeft />
					</button>
					<label class="visually-hidden" for={searchId}>
						{t("shell.searchLabel")}
					</label>
					<div class="grow">
						<SearchField id={searchId} query={query} setQuery={setQuery} autoFocus />
					</div>
				</div>
			</div>
		</div>
	);
}

export function BottomNav() {
	const chatActive = place.value.kind === "chat";
	const channelActive = place.value.kind === "channels" || place.value.kind === "channel" || place.value.kind === "subscriptions";
	const onRequests = requestsActive();
	const contactsActive = place.value.kind === "people" && !onRequests;
	const filesActive = place.value.kind === "storage";
	const settingsActive = place.value.kind === "account" || place.value.kind === "settings";
	return (
		<nav class="bottom-nav" aria-label={t("shell.bottomNavAria")}>
			<button type="button" class="bottom-nav__item" aria-current={chatActive ? "page" : undefined} onClick={() => openChat(null)}>
				<IconChatBubble class="icon" aria-hidden="true" />
				<span class="bottom-nav__label">{t("shell.navChats")}</span>
				<CountBadge count={unreadMessagesCount} class="badge bottom-nav__badge" />
			</button>
			<button
				type="button"
				class="bottom-nav__item"
				aria-current={channelActive ? "page" : undefined}
				onClick={() => goTo({ kind: "channels" })}
			>
				<IconHash class="icon" aria-hidden="true" />
				<span class="bottom-nav__label">{t("nav.channels")}</span>
			</button>
			<button type="button" class="bottom-nav__item" aria-current={contactsActive ? "page" : undefined} onClick={() => goTo({ kind: "people" })}>
				<IconPerson class="icon" aria-hidden="true" />
				<span class="bottom-nav__label">{t("nav.contacts")}</span>
			</button>
			<button
				type="button"
				class="bottom-nav__item"
				aria-current={onRequests ? "page" : undefined}
				onClick={() => goTo({ kind: "people", section: "requests" })}
			>
				<IconPersonAdd class="icon" aria-hidden="true" />
				<span class="bottom-nav__label">{t("shell.navRequests")}</span>
				<CountBadge count={incomingRequests.value.length} class="badge bottom-nav__badge" />
			</button>
			<button type="button" class="bottom-nav__item" aria-current={filesActive ? "page" : undefined} onClick={() => goTo({ kind: "storage" })}>
				<IconFolder class="icon" aria-hidden="true" />
				<span class="bottom-nav__label">{t("nav.files")}</span>
			</button>
			<button type="button" class="bottom-nav__item" aria-current={settingsActive ? "page" : undefined} onClick={() => goTo({ kind: "account" })}>
				<IconGear class="icon" aria-hidden="true" />
				<span class="bottom-nav__label">{t("nav.settings")}</span>
			</button>
		</nav>
	);
}
