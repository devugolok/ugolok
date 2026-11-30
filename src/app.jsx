import { useState, useEffect, useRef } from "preact/hooks";
import Quick from "./ui/screens/quick/index.jsx";
import Diagnostics from "./ui/screens/diagnostics.jsx";
import Placeholder from "./ui/screens/placeholder.jsx";
import Unlock from "./ui/screens/unlock/index.jsx";
import Profile from "./ui/screens/profile.jsx";
import Contacts from "./ui/screens/contacts.jsx";
import Discovery from "./ui/screens/discovery.jsx";
import Chat from "./ui/screens/chat/index.jsx";
import Channels from "./ui/screens/channels.jsx";
import Settings from "./ui/screens/settings.jsx";
import Security from "./ui/screens/security.jsx";
import Journal from "./ui/screens/journal.jsx";
import Today from "./ui/screens/today.jsx";
import Files from "./ui/screens/files/index.jsx";
import Help from "./ui/screens/help.jsx";
import Search from "./ui/screens/search.jsx";
import { currentUser, dbKeySig, privKeySig, onLock } from "./ui/signals/auth.js";
import { publish, ensureConnected } from "./ui/signals/transport.js";
import { startPlayerBridge } from "./domain/files/player-bridge.js";
import { safeExternalUrl } from "./core/markdown/sanitize.js";
import { loadUiSettings, saveUiSettings } from "./domain/settings/ui-settings.js";
import { setAutoDownloadMode } from "./domain/files/background-download.js";
import { applyCustomPalette } from "./ui/theme/palette-apply.js";
import { applyUiScale } from "./ui/theme/ui-scale.js";
import { applyThemeMode, toggleThemeMode } from "./ui/theme/theme-mode.js";
import { setLocale, t } from "./ui/signals/i18n.js";
import { place, goTo, goBackOnePlace } from "./ui/signals/place.js";
import { landOnSessionHome, sessionHomeLanded } from "./ui/signals/session-home.js";
import { goUpFilesFolder } from "./ui/signals/files.js";
import { pendingNavTarget, applyNavTarget } from "./ui/signals/notification-nav.js";
import { messagingActivity } from "./ui/signals/chats.js";
import { refreshContacts } from "./ui/signals/contacts.js";
import { journalEntries, refreshJournal } from "./ui/signals/journal.js";
import { configureDefaultBackend } from "./domain/notifications/notifier.js";
import { getPlatform } from "./platform/index.js";
import { pushToast } from "./ui/signals/toasts.js";
import { isPushSupported, isPushEnabled, hasSeenPushOnboarding, markPushOnboardingSeen } from "./domain/push/registration.js";
import ToastHost from "./ui/components/toast-host.jsx";
import UpdateBanner from "./ui/components/update-banner.jsx";
import CallOverlay from "./ui/components/call-overlay.jsx";
import DiagTraceBadge from "./ui/components/diag-trace-badge.jsx";
import MediaOverlay from "./ui/components/media/media-overlay.jsx";
import SyncProgressBar from "./ui/components/sync-progress-bar.jsx";
import { NOTIFICATION_SOUND_DATA_URI } from "./domain/notifications/sound-asset.js";
import AccountMenu from "./ui/components/account-menu.jsx";
import { DesktopNav, DesktopTopbar, MobileChrome, BottomNav, useSubscribedChannels } from "./ui/components/shell-nav.jsx";
import { acquireServiceHealth } from "./ui/signals/service-health.js";
import RoomsOverlay from "./ui/components/rooms-overlay.jsx";
import { roomsScreenActive, roomsMinimized } from "./ui/signals/rooms.js";
import { desktopShell, startShellLayoutWatch, isListPlace, isNestedConversation, hidesBottomNav, nextChromeHidden, keyboardInsetPx, prefersReducedMotion } from "./ui/signals/shell-layout.js";
import { accountMenuRequest } from "./ui/signals/account-menu.js";
import Problems from "./ui/screens/problems.jsx";
import Subscriptions from "./ui/screens/subscriptions.jsx";
import "./ui/signals/uploads.js";
import "./ui/signals/quota.js";
import Plans from "./ui/screens/plans.jsx";

onLock(() => {
	roomsScreenActive.value = false;
	roomsMinimized.value = false;
});

function MainShell() {
	const [themeMode, setThemeMode] = useState(null); // null="как в системе" — см. theme-mode.js
	const [menuOpen, setMenuOpen] = useState(false);
	const [searchOpen, setSearchOpen] = useState(false);
	const [chromeHidden, setChromeHidden] = useState(false);
	const ownerPubkey = currentUser.value.id;
	const privKey = privKeySig.value;
	const dbKey = dbKeySig.value;

	// Найдено пользователем (запрос переключателя тем) — раньше accentColorId/
	// uiScale ТОЖЕ применялись лениво, только при первом визите на "Настройки" в
	// этой сессии (settings.jsx's mount-эффект был единственной точкой). Тема —
	// особенно заметный случай (вспышка чужой темы до первого визита в Настройки),
	// поэтому применяем все три СРАЗУ здесь, как только открылся сам MainShell —
	// не только theme, заодно закрывает тот же пробел для accent/scale.
	useEffect(() => {
		loadUiSettings(ownerPubkey, dbKey).then((loaded) => {
			applyCustomPalette(loaded.customPalette);
			applyUiScale(loaded.uiScale);
			applyThemeMode(loaded.themeMode);
			setThemeMode(loaded.themeMode);
			// Этап 64 — тот же принцип, что accent/scale/theme выше: применить СРАЗУ
			// при заходе в MainShell, не ждать, пока пользователь откроет Настройки
			// (иначе после логина интерфейс на секунду показывает язык, определённый
			// currentLocale's дефолтом при загрузке модуля, вместо явного выбора
			// пользователя, сохранённого для ЭТОГО аккаунта).
			setLocale(loaded.language);
			setAutoDownloadMode(loaded.mediaAutoDownload);
			// enter-app уже открыл домашнюю до первого кадра. Повторно не дёргаем
			// место, если тот заход успел. Если нет (сбой до land) — открываем здесь.
			if (!sessionHomeLanded(ownerPubkey)) {
				landOnSessionHome(ownerPubkey, dbKey, loaded, { force: false }).catch(() => {});
			}
		});
	}, [ownerPubkey]);

	// Найдено живой проверкой (этап 53-довесок): ensureConnected() вызывался
	// только точечно изнутри отдельных экранов (Обзор/Контакты/Каналы/Чат/
	// Профиль) — "Журнал"/"Файлы"/сам сайдбар соединение не инициировали
	// вовсе. Пользователь, чей первый взгляд после логина/разблокировки
	// приходится на один из этих экранов, видел "офлайн" и пустой
	// профиль/список чатов, пока не переходил на "подключающий" экран —
	// bootstrap (включая hydrateOwnProfile, kind 0/3/30050/…) не запускался.
	// ensureConnected идемпотентен (см. transport.js — де-дуп по
	// connectedForPubkey/connectPromise), поэтому безопасно вызвать его ещё
	// раз здесь и ещё раз с каждого экрана ниже — повторные вызовы не
	// пересоздают соединение. Ошибка — best-effort: ServicesStatusPanel уже
	// отражает состояние сервисов реактивно, отдельный экран покажет её сам,
	// если попытается что-то запросить без соединения.
	useEffect(() => {
		ensureConnected(ownerPubkey, privKey, dbKey).catch(() => {});
	}, [ownerPubkey]);

	// Проверки relay/Blossom/TURN — у общего владельца (signals/service-health.js) на всё время
	// сеанса, а не у боковой панели: журнал состояний и плитка «Сервисы» диагностики получают
	// статусы, даже когда панели нет; повторный acquire пробы не дублирует.
	useEffect(() => acquireServiceHealth(), []);

	// Этап 53 И4 (задача 4.1) — обработчик сообщений SW->страница для
	// перехвата Range (CONTRACTS.md/DESIGN.md). Один раз на приложение,
	// не завязан на ownerPubkey (реестр открытых файлов — player-bridge.js).
	useEffect(() => startPlayerBridge(), []);

	// Э-PUSH П3.5 — одноразовое ненавязчивое предложение включить функцию
	// (ИП6: не включать без согласия). Тост — уже существующая инфраструктура
	// (toasts.js), не новый компонент: сам собой исчезает через ~4.5с, если
	// проигнорировать, это и есть "ненавязчиво" — постоянный доступ к функции
	// всегда есть в Настройках (П3.4). Флаг "видели" — device-local, не
	// per-account (markPushOnboardingSeen), поэтому переключение между
	// аккаунтами на этом устройстве не показывает тост повторно; отмечается
	// ТОЛЬКО когда реально показан — если сейчас не supported (например
	// сервер ещё не настроен), тост остаётся "не показанным" и появится
	// позже, когда условие выполнится.
	useEffect(() => {
		if (hasSeenPushOnboarding()) return;
		if (!isPushSupported() || isPushEnabled()) return;
		markPushOnboardingSeen();
		pushToast({
			title: t("settings.pushBackground.onboardingToastTitle"),
			body: t("settings.pushBackground.onboardingToastBody"),
			onClick: () => goTo({ kind: "settings", tab: "notifications" }),
		});
	}, [ownerPubkey]);

	// Э1.4/§4.3 ТЗ-NATIVE-APPS — на вебе клик по внешней ссылке остаётся
	// стандартным поведением браузера (перехватчик сразу выходит, ничего не
	// трогает). В нативных оболочках клик по target="_blank"/обычной <a>
	// внутри WebView обычно уводит либо в никуда, либо в свой же WebView без
	// системного браузера — перехватываем capture-фазой и открываем явно.
	// Единственное реальное место сегодня — target="_blank" в markdown-view.jsx
	// (E1-INVENTORY.md), но перехватчик глобальный, не завязан на конкретный компонент.
	useEffect(() => {
		if (getPlatform().shell === "web") return;
		function onClickCapture(e) {
			const a = e.target.closest?.("a[href]");
			if (!a) return;
			const href = a.getAttribute("href");
			if (!href || href.startsWith("#")) return;
			const safe = safeExternalUrl(href);
			if (!safe) {
				// javascript: и прочие схемы в WebView исполнились бы в приложении,
				// где ключ уже разблокирован. Клик глотаем. Обычная относительная
				// ссылка остаётся браузеру.
				const raw = href.replace(/[\x00-\x1F\x7F]/g, "").trim();
				if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
					e.preventDefault();
					e.stopPropagation();
				}
				return;
			}
			e.preventDefault();
			// Найдено на platform.info()/config.load() (Э3, живые баги) — тот же
			// принцип: метод адаптера может быть ещё не реализован (capacitor.js) —
			// не даём клику по ссылке молча зависнуть необработанным исключением.
			try {
				Promise.resolve(getPlatform().links.openExternal(safe)).catch(() => {});
			} catch {
				// не реализовано на этой платформе — ссылка просто не открылась
			}
		}
		document.addEventListener("click", onClickCapture, true);
		return () => document.removeEventListener("click", onClickCapture, true);
	}, []);

	// Э4.5 ТЗ-NATIVE-APPS — аппаратная кнопка «Назад» на Android: закрыть
	// оверлей/модалку → закрыть drawer → шаг назад по навигации → на корне
	// свернуть (App.minimizeApp() в capacitor.js, если cb вернул false — не
	// завершать процесс). Первые два уровня — ОДИН механизм: [role="dialog"]
	// (общий атрибут, уже последовательно применяемый во ВСЕХ модалках/
	// оверлеях проекта — add-contact-modal/call-overlay/file-picker/contact-
	// modal/free-space-dialog/file-info-dialog/delete-chat-dialog/image-modal/
	// rooms-overlay/remove-contact-dialog) и .sidebar-open (drawer) уже
	// закрываются СВОИМИ локальными keydown-Escape-обработчиками (см. выше в
	// этом файле и в каждом из компонентов) — синтетический Escape переиспользует
	// их БЕЗ дублирования логики закрытия в каждом месте. Третий уровень —
	// goBackOnePlace() (place.js, 10.1 "состояние места" — единственный
	// источник "где я нахожусь"). Только Android: на desktop нет аппаратной
	// кнопки "Назад" вообще, на iOS (Э5, отложен) контракт тот же метод, но
	// пока не проверено — сознательно не включаем шире, чем capacitor.
	//
	// НЕ покрыто: экран входа/регистрации (unlock.jsx, до логина) — та же
	// граница, что уже принята для перехватчика внешних ссылок выше (эффект
	// живёт в MainShell, не в App) — на Unlock "Назад" даёт дефолтное
	// поведение Android (закрыть activity), не проверено живьём отдельно.
	useEffect(() => {
		if (getPlatform().shell !== "capacitor") return;
		return getPlatform().ui.setBackHandler(() => {
			if (document.querySelector('[role="dialog"]')) {
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
				return true;
			}
			// Вложенная папка файлов — ещё не корень раздела, даже если домашняя — файлы.
			if (place.value.kind === "storage" && goUpFilesFolder()) return true;
			return goBackOnePlace();
		});
	}, []);

	// Простой бинарный тумблер (тот же UX, что демо Opus, VISUAL.md) — переключает
	// от ТЕКУЩЕЙ эффективной темы даже если пользователь ещё ни разу не выбирал
	// явно (themeMode=null). saveUiSettings — best-effort здесь: локальный эффект
	// (applyThemeMode) уже применён синхронно, сбой публикации не должен откатывать
	// визуальный отклик пользователю (тот же принцип, что handleAccentClick).
	function handleToggleTheme() {
		const next = toggleThemeMode(themeMode);
		applyThemeMode(next);
		setThemeMode(next);
		loadUiSettings(ownerPubkey, dbKey).then((current) => {
			saveUiSettings(ownerPubkey, privKey, dbKey, { ...current, themeMode: next }, publish).catch(() => {});
		});
	}

	// Этап 47-довесок — ОДИН раз подключаем свой тост + звуковой ассет к
	// дефолтному backend'у notifier.js (domain-слой не знает о UI/тостах вовсе,
	// см. backend.js). Настраивается здесь, а не в notifier.js, потому что
	// pushToast/аудио — UI-специфичные зависимости.
	useEffect(() => {
		// НАЙДЕНО ЖИВЫМ ИСПОЛЬЗОВАНИЕМ: backend.js вызывает onToast(title, body, onClick)
		// ПОЗИЦИОННО (тот же стиль, что showPopup(title, body, onClick)), а pushToast ждёт
		// ОДИН объект {title, body, onClick} — без адаптера title/body попадали бы
		// неправильно, а onClick вовсе терялся бы: клик по тосту не переходил "к месту
		// события" ни при каких обстоятельствах, хотя backend.js его честно передавал.
		configureDefaultBackend({ onToast: (title, body, onClick) => pushToast({ title, body, onClick }), audioSrc: NOTIFICATION_SOUND_DATA_URI });
	}, []);

	// Редизайн интерфейса, этап 10.1 (CONTRACTS.md/DESIGN.md) — клик по
	// уведомлению (тост/нативное) переходит "к месту события": applyNavTarget
	// пишет ПРЯМО в place (единое состояние места) — отдельного переключения
	// вкладки нава не нужно, рендер уже читает place.value.kind напрямую.
	// Раньше здесь было ТРИ отдельных useEffect-синхронизатора (activeId ⇐
	// activeChatPubkey/activeChannelId/pendingNavTarget, отчёт A1/A3) — вся
	// причина их существования (три независимых сигнала могли разойтись)
	// устранена самим единым place, синхронизировать больше нечего.
	useEffect(() => {
		const target = pendingNavTarget.value;
		if (!target) return;
		applyNavTarget(target);
		pendingNavTarget.value = null;
	}, [pendingNavTarget.value]);

	// Этап 47 — бейджи "[N]" в наве. Тот же триггер (messagingActivity), что уже
	// используют contacts.jsx/channels.jsx для перечитывания своих списков — здесь
	// просто ещё один потребитель того же bump-сигнала. refreshContacts — на случай,
	// если пользователь ни разу не открывал "Контакты" в этой сессии (contacts.value
	// иначе остался бы пустым, unread-сумма всегда 0).
	useEffect(() => {
		refreshContacts(ownerPubkey);
		// Этап 50 — тот же триггер, для бейджа "Журнал [N]" (непрочитанные записи).
		refreshJournal(ownerPubkey, dbKey);
	}, [ownerPubkey, messagingActivity.value]);

	const unreadJournalCount = journalEntries.value.filter((e) => !e.read).length;
	const subscribed = useSubscribedChannels();
	const mainRef = useRef(null);
	const scrollYRef = useRef(0);
	const chromeLockRef = useRef(0);

	useEffect(() => startShellLayoutWatch(), []);

	useEffect(() => place.subscribe(() => setMenuOpen(false)), []);

	useEffect(
		() =>
			accountMenuRequest.subscribe((n) => {
				if (n > 0) setMenuOpen(true);
			}),
		[],
	);

	useEffect(() => {
		const root = mainRef.current;
		if (!root) return undefined;
		function onScroll(e) {
			const el = e.target;
			if (!el?.classList?.contains("scroller")) return;
			const y = el.scrollTop;
			const deltaY = y - scrollYRef.current;
			scrollYRef.current = y;
			// Сжатие шапки меняет высоту ленты и само шлёт scroll.
			// Без паузы жест и ответный сдвиг крутят шапку туда-сюда — на контактах это мигание.
			if (performance.now() < chromeLockRef.current) return;
			setChromeHidden((hidden) => {
				const next = nextChromeHidden({
					hidden,
					reducedMotion: prefersReducedMotion(),
					keyboardOpen: keyboardInsetPx() > 40,
					listView: isListPlace(place.value),
					scrollTop: y,
					deltaY,
				});
				if (next !== hidden) chromeLockRef.current = performance.now() + 400;
				return next;
			});
		}
		root.addEventListener("scroll", onScroll, true);
		return () => root.removeEventListener("scroll", onScroll, true);
	}, []);

	const noTabs = !desktopShell.value && hidesBottomNav(place.value);
	const showTabs = !desktopShell.value && !hidesBottomNav(place.value);
	const nested = isNestedConversation(place.value);
	return (
		<div class={`shell stack${chromeHidden && !desktopShell.value ? " shell--tuck" : ""}${noTabs ? " shell--no-tabs" : ""}${showTabs ? " shell--tabs" : ""}${nested ? " shell--nested" : ""}`}>
			<div class="shell-safe-top" aria-hidden="true" />
			<ToastHost />
			<UpdateBanner />
			<DiagTraceBadge />
			<SyncProgressBar />
			{/* Этап 48 — CallOverlay ВНЕ .app-layout: полноэкранные состояния
			    (входящий/исходящий звонок) — намеренно фиксированный modal поверх
			    ВСЕГО, включая сайдбар. Компактная плашка (CONNECTED) — обычный
			    block-элемент в потоке, сжимающий .app-layout по высоте, а не
			    перекрывающий его (иначе плашка накрывала бы верх сайдбара). */}
			<CallOverlay />
			{/* Этап D медиа-подсистемы — MediaOverlay ВНЕ .app-layout по тому же
			    принципу, что CallOverlay: полноэкранный просмотр/свёрнутая плашка
			    должны пережить переход между разделами (MEDIA-SPEC.md §7.5), не
			    размонтируясь вместе с текущим экраном. z-index ниже CallOverlay
			    (styles/screens: .media-overlay 190 < .call-overlay 200 < .top-corner-actions
			    300) — звонок приоритетнее (И2 и так приостанавливает воспроизведение,
			    но чтобы вплывающий чат-звонок не оказался ПОД просмотрщиком). */}
			<MediaOverlay />
			<AccountMenu open={menuOpen} onClose={() => setMenuOpen(false)} themeMode={themeMode} onToggleTheme={handleToggleTheme} />
			<div class="app-shell-inner stack grow">
			<div class={`app-layout grow${isNestedConversation(place.value) ? " app-layout--nested" : ""}`}>
			{desktopShell.value && <DesktopNav subscribed={subscribed} />}
			<div class="stack grow">
			{desktopShell.value ? (
				<DesktopTopbar unreadJournalCount={unreadJournalCount} onOpenMenu={() => setMenuOpen(true)} />
			) : (
				<MobileChrome
					unreadJournalCount={unreadJournalCount}
					chromeHidden={chromeHidden}
					searchOpen={searchOpen}
					setSearchOpen={setSearchOpen}
					onOpenMenu={() => setMenuOpen(true)}
				/>
			)}
			<div class="main-content grow" ref={mainRef}>
				{place.value.kind === "diagnostics" && <Diagnostics />}
				{place.value.kind === "profile" && <Profile />}
				{place.value.kind === "help" && <Help />}
				{place.value.kind === "people" && <Contacts />}
				{place.value.kind === "discovery" && <Discovery />}
				{place.value.kind === "chat" && <Chat />}
				{(place.value.kind === "channels" || place.value.kind === "channel") && <Channels />}
				{place.value.kind === "settings" && <Settings />}
				{place.value.kind === "security" && <Security />}
				{place.value.kind === "journal" && <Journal />}
				{place.value.kind === "today" && <Today onBack={() => goTo({ kind: "journal" })} />}
				{place.value.kind === "storage" && <Files />}
				{place.value.kind === "plans" && <Plans />}
				{place.value.kind === "search" && <Search />}
				{place.value.kind === "problems" && <Problems />}
				{place.value.kind === "subscriptions" && <Subscriptions />}
				{(() => {
					const KNOWN_KINDS = ["diagnostics", "profile", "help", "people", "discovery", "chat", "channels", "channel", "settings", "security", "journal", "today", "storage", "plans", "search", "problems", "subscriptions"];
					if (KNOWN_KINDS.includes(place.value.kind)) return null;
					return <Placeholder title={place.value.kind} />;
				})()}
			</div>
			</div>
			{!desktopShell.value && <BottomNav />}
			</div>
			</div>
		</div>
	);
}

function handleRoomsExit() {
	roomsScreenActive.value = false;
	roomsMinimized.value = false;
}

export default function App() {
	const user = currentUser.value;

	// Редизайн интерфейса, "область контента" — залогинен + комната открыта:
	// MainShell остаётся смонтирован ПОД оверлеем (не заменяется), сворачивание —
	// просто CSS у RoomsOverlay (см. её комментарий), сайдбар покажет активную
	// сводку вместо строки-приглашения (QuickConnectRow, nav-groups.jsx), пока
	// roomsScreenActive.
	if (user && roomsScreenActive.value) {
		return (
			<>
				<MainShell />
				<RoomsOverlay minimized={roomsMinimized.value} onExit={handleRoomsExit} onMinimize={() => (roomsMinimized.value = true)} />
			</>
		);
	}

	// ROOMS-SPEC.md §1.4 — не залогинен, но "Быстрая связь" всё равно открыта:
	// сворачивать НЕКУДА (сайдбара нет) — тот же полноэкранный Quick, что был
	// всегда, без модального оверлея/сводки. Гостевой доступ (temp-chat) —
	// собственная, независимая от этого сигнала ветка внутри unlock.jsx.
	if (roomsScreenActive.value) {
		return <Quick onExit={handleRoomsExit} />;
	}

	if (user) {
		return <MainShell />;
	}

	// Единый стартовый экран (unlock.jsx) — вход, регистрация и "другие способы"
	// живут виджетами одной страницы, отдельный роут /onboarding больше не нужен.
	return <Unlock />;
}
