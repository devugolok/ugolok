import { useState, useEffect, useRef } from "preact/hooks";
import { generateMnemonic } from "../../../core/crypto/mnemonic.js";
import { getPublicKey } from "../../../core/crypto/keys.js";
import { encryptAndStore, decryptPrivateKey, listAccounts, getProfile, lastUnlockBucket } from "../../../core/crypto/keystore.js";
import { t, tPlural, currentLocale, errorMessage } from "../../signals/i18n.js";
import { resetLocalDatabase } from "../../../core/store/database.js";
import { getRememberedAccountId } from "../../signals/auth.js";
import { applyThemeMode } from "../../theme/theme-mode.js";
import { getPreLoginTheme, setPreLoginTheme } from "../../theme/pre-login-theme.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import Avatar from "../../components/avatar.jsx";
import HelpContent from "../../components/help-content.jsx";
import DownloadContent from "../../components/download-content.jsx";
import IconDownload from "../../icons/download.jsx";
import { currentVisitorPlatform } from "../../visitor-platform.js";
import StartStatus from "../../components/start-status.jsx";
import IconMicrophone from "../../icons/microphone.jsx";
import IconVault from "../../icons/vault.jsx";
import IconKey from "../../icons/key.jsx";
import IconArrowRight from "../../icons/arrow-right.jsx";
import IconSun from "../../icons/sun.jsx";
import IconMoon from "../../icons/moon.jsx";
import BrandMark from "../../icons/brand-mark.jsx";
import Quick, { activeRoomSummary } from "../quick/index.jsx";
import { pendingInvite, inviteArrivals } from "../../signals/rooms.js";
import { newAccountError } from "./password-rules.js";
import { LoadingStep, DbErrorStep } from "./status-steps.jsx";
import { CreateAccountStep, CreateGenerateStep, CreateConfirmStep } from "./create-steps.jsx";
import { ImportMnemonicStep, ImportKeyStep, AdvancedPasswordStep } from "./import-steps.jsx";
import { enterApp } from "./enter-app.js";
import { useCallUnlock } from "./use-call-unlock.js";
import { attachStartLight, lightClass } from "./start-light.js";
import { pickCheckIndices } from "./check-words.js";
import { SiteFooter } from "./start-parts.jsx";



function lastUnlockLabel(ts) {
	const bucket = lastUnlockBucket(ts);
	if (!bucket) return null;
	if (bucket.kind === "today") return t("unlock.main.accountMeta.today");
	if (bucket.kind === "yesterday") return t("unlock.main.accountMeta.yesterday");
	if (bucket.kind === "days") return tPlural("unlock.main.accountMeta.daysAgo", bucket.count);
	return t("unlock.main.accountMeta.date", {
		date: new Intl.DateTimeFormat(currentLocale.value, { day: "numeric", month: "short" }).format(new Date(bucket.ts)),
	});
}

// Стартовый экран — первое, что видит и гость, и вернувшийся пользователь (единый
// экран по решению пользователя: раньше это были два разных роута/компонента,
// Unlock и Onboarding, теперь слиты в один — вход, регистрация и "другие способы"
// живут виджетами одной страницы, без перехода между роутами).
export default function Unlock() {
	const [step, setStep] = useState("loading");
	const [accounts, setAccounts] = useState([]);
	const [preLoginThemeState, setPreLoginThemeState] = useState(() => getPreLoginTheme());

	function togglePreLoginTheme() {
		const next = preLoginThemeState === "dark" ? "light" : "dark";
		applyThemeMode(next);
		setPreLoginTheme(next);
		setPreLoginThemeState(next);
	}

	// Метка для ui/reload-gate.js: на каком шаге входа/регистрации человек. Пока идёт
	// регистрация (сид-фраза, подтверждение, пароль), автоперезагрузка страницы запрещена.
	useEffect(() => {
		document.documentElement.setAttribute("data-auth-flow", step);
		return () => document.documentElement.removeAttribute("data-auth-flow");
	}, [step]);

	// «Свет из угла» (screens/start.css) — чистый CSS; здесь только пауза в скрытой вкладке и
	// «без движения» на слабых устройствах. Одна подписка visibilitychange, таймеров нет.
	useEffect(() => attachStartLight(), []);

	// Крем на всё окно. Класс на <html>: фон body задаёт body:has(.auth-layout)
	// через --start-page-bg, и переменная с html туда наследуется. Снимается с экраном входа.
	useEffect(() => {
		const root = document.documentElement;
		root.classList.toggle("u-start-paper", preLoginThemeState === "light");
		return () => root.classList.remove("u-start-paper");
	}, [preLoginThemeState]);

	// Какой раздел показан в <main> стартовой страницы (не связано с "step" —
	// тот управляет всем экраном целиком: логин/регистрация/раскрытие мнемоники
	// и т.п., этот — только контентом <main> ВНУТРИ step === "main").
	// "temp-chat" — пока заглушка (пользователь: "отдельная масштабная задача"),
	// "help" — переиспользует ту же справку, что и залогиненный раздел
	// (см. components/help-content.jsx).
	// К2 — пришёл по ссылке-приглашению: сразу в "Быструю связь", Quick сам
	// заберёт приглашение и покажет "Вас позвали". Эффект — ссылка, нажатая,
	// пока главная уже открыта.
	// "#/download" — ссылка прямо на экран «Скачать» (её можно отправить).
	// Без эффекта «приглашение → вид»: вид вычисляется при отрисовке. Пришло новое приглашение
	// (счётчик inviteArrivals сдвинулся с последнего перехода) — показываем «Быструю связь» сразу,
	// без кадра главной; Quick заберёт приглашение, а вид останется, пока человек сам не уйдёт.
	const [viewState, setViewState] = useState(() => ({
		name: pendingInvite.value ? "temp-chat" : __TARGET__ === "web" && location.hash === "#/download" ? "download" : "home",
		seenInvite: inviteArrivals.value,
	}));
	const mainView = inviteArrivals.value !== viewState.seenInvite ? "temp-chat" : viewState.name;
	const setMainView = (name) => setViewState({ name, seenInvite: inviteArrivals.value });

	// Общая шапка (лого + Справка + переключатель темы) — одна и та же на
	// step==="main" и на всех остальных шагах (мнемоника/подтверждение/
	// импорт/пароль/done), которые раньше возвращали голый <main> без неё
	// (живая находка: заголовок "подтверждения фразы" никак не был связан с
	// Справкой/темой, выглядело как другой экран). И там, и там клик по
	// логотипу/Справке просто возвращает на главный шаг — на остальных
	// шагах там всё равно нет своего mainView==="help" контента.
	function renderAuthHeader() {
		// Шаги мнемоники/подтверждения/импорта/пароля/done возвращают голый
		// <>…<main></> без .screen/.auth-layout — тот wrapper обычно и
		// отвечает за отступ под статус-бар (его padding-block-start на
		// самом .auth-layout, см. styles/screens/unlock.css). Здесь шапка — первый элемент
		// на экране, значит ей и считать этот отступ самой (--standalone).
		return (
			<header class="site-header bar" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
				<button
					type="button"
					class="logo row logo-link"
					style={{ "--gap": "var(--space-2xs)", "--align": "center" }}
					onClick={() => {
						setStep("main");
						setMainView("home");
					}}
					aria-label={t("unlock.main.logoHomeAria")}
				>
					<BrandMark class="unlock-logo-mark" width="28" height="28" />
					<span class="logo-name">{t("app.name")}</span>
				</button>
				{/* «Скачать» — посередине между лого и "Справкой". Внутри самого
				    приложения (Android/десктоп) скачивать нечего — ссылки нет. */}
				{__TARGET__ === "web" && (
					<button
						type="button"
						class={mainView === "download" ? "site-nav-link nav-link-btn--active site-header-download" : "site-nav-link site-header-download"}
						onClick={() => {
							setStep("main");
							setMainView(mainView === "download" ? "home" : "download");
						}}
					>
						<IconDownload class="icon" aria-hidden="true" />
						{t("unlock.main.downloadLink")}
					</button>
				)}
				<div class="site-header__actions">
					<button
						type="button"
						class={mainView === "help" ? "site-nav-link nav-link-btn--active" : "site-nav-link"}
						onClick={() => {
							setStep("main");
							setMainView(mainView === "help" ? "home" : "help");
						}}
					>
						{t("unlock.main.helpLink")}
					</button>
					<button type="button" class="icon-btn unlock-theme-toggle" onClick={togglePreLoginTheme} aria-label={t("themeStatus.panelAria")}>
						{preLoginThemeState === "dark" ? <IconSun /> : <IconMoon />}
					</button>
				</div>
			</header>
		);
	}

	// Вкладки Войти | Создать на step === "main" (взаимоисключающие).
	const visitorPlatform = currentVisitorPlatform();
	const [openLoginForId, setOpenLoginForId] = useState(null);
	const [loginPassword, setLoginPassword] = useState("");
	const passwordInputRef = useRef(null);

	const [regLogin, setRegLogin] = useState("");
	const [regPassword, setRegPassword] = useState("");
	const [regPasswordConfirm, setRegPasswordConfirm] = useState("");

	const [mnemonic, setMnemonic] = useState("");
	// Три слова (индексы 0..11), которые попросим вписать при проверке фразы, и введённое.
	const [checkIndices, setCheckIndices] = useState([]);
	const [checkAnswers, setCheckAnswers] = useState(["", "", ""]);
	const [importInput, setImportInput] = useState("");
	const [privKey, setPrivKey] = useState(null);
	const [advLogin, setAdvLogin] = useState("");
	const [password, setPassword] = useState("");
	const [passwordConfirm, setPasswordConfirm] = useState("");

	const [pendingLogin, setPendingLogin] = useState("");
	const [error, setError] = useState("");
	// Био под именем в раскрытой карточке входа (пользователь) — listAccounts()
	// его не даёт (только id/login/avatar/hasMnemonic), отдельный запрос
	// getProfile per id. Тот же уровень доступа, что уже есть у avatar в
	// этом же списке — bio лежит в keystore нешифрованным, читать до входа
	// не новый прецедент.
	const [openAccountBio, setOpenAccountBio] = useState("");
	const [dbErrorIncompatible, setDbErrorIncompatible] = useState(true);

	useEffect(() => {
		(async () => {
			try {
				const list = await listAccounts();
				setAccounts(list);
				if (list.length > 0) {
					const remembered = getRememberedAccountId();
					const match = list.find((a) => a.id === remembered);
					setOpenLoginForId(match ? match.id : list[0].id);
				}
				// listAccounts может ответить уже после того, как человек ушёл
				// на шаг 12 слов или пароль устройства. Возврат на «main» стирал форму.
				setStep((current) => (current === "loading" ? "main" : current));
			} catch (e) {
				// Несовместимая со старой схемой локальная база (UpgradeError — смена
				// первичного ключа, Dexie так не умеет, см. tests/dexie-migration.test.js)
				// или иная причина (другая вкладка держит апгрейд, ограничение хранилища).
				// AUDIT-EGOROD E3: раньше любой сбой открытия вёл только к кнопке «стереть
				// всё» — теперь для НЕ-совместимостных причин первым идёт «повторить».
				setDbErrorIncompatible(e?.name === "UpgradeError");
				setStep("db-error");
			}
		})();
	}, []);

	// Био для раскрытой карточки входа — отдельно от listAccounts() (тот его
	// не отдаёт), запрашивается заново при смене openLoginForId. Хук должен
	// стоять здесь, а не рядом с использованием (JSX ниже, "step === main") —
	// там уже прошли несколько ранних return для других step, порядок хуков
	// нарушился бы.
	useEffect(() => {
		if (!openLoginForId) {
			setOpenAccountBio("");
			return;
		}
		let cancelled = false;
		getProfile(openLoginForId)
			.then((profile) => {
				if (!cancelled) setOpenAccountBio(profile.bio);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [openLoginForId]);

	useEffect(() => {
		if (step !== "main" || mainView !== "home" || !openLoginForId) return;
		passwordInputRef.current?.focus();
	}, [openLoginForId, mainView, step]);

	// Разблокировка входящим звонком (сейф с ключом за отпечатком) — хук use-call-unlock.js.
	useCallUnlock(enterApp);

	async function handleResetDatabase() {
		await resetLocalDatabase();
		location.reload();
	}

	function openLoginFor(id) {
		setError("");
		setLoginPassword("");
		setOpenLoginForId(id);
	}

	async function handleLoginSubmit(e) {
		e.preventDefault();
		if (!openLoginForId) {
			setError(t("unlock.main.loginForm.selectAccountError"));
			return;
		}
		try {
			const key = await decryptPrivateKey(loginPassword, openLoginForId);
			const account = accounts.find((a) => a.id === openLoginForId);
			await enterApp(openLoginForId, account?.login ?? "", key);
		} catch {
			setError(t("unlock.main.loginForm.wrongPasswordError"));
		}
	}

	async function handleRegisterSubmit(e) {
		e.preventDefault();
		const invalid = newAccountError({ login: regLogin, password: regPassword, confirm: regPasswordConfirm });
		if (invalid) {
			setError(t(invalid.key, invalid.params));
			return;
		}
		setError("");
		const generated = generateMnemonic();
		setMnemonic(generated);
		setPendingLogin(regLogin.trim());
		setCheckIndices(pickCheckIndices());
		setCheckAnswers(["", "", ""]);
		setStep("create-generate");
	}

	// Вход в один из потоков со стартового экрана: «Я здесь впервые» (create) или «У меня уже есть
	// аккаунт» (restore → 12 слов; из него же — ссылка «Войти по ключу»).
	function openFlow(kind) {
		setError("");
		setAdvLogin("");
		setPassword("");
		setPasswordConfirm("");
		setImportInput("");
		// Сброс для ВСЕХ веток: устаревшая фраза прошлой попытки не должна попасть в encryptAndStore.
		setMnemonic("");
		setPrivKey(null);
		if (kind === "create") {
			setRegLogin("");
			setRegPassword("");
			setRegPasswordConfirm("");
			setStep("create-account");
		} else {
			setStep("import-mnemonic");
		}
	}

	async function handleAdvancedPasswordSubmit(e) {
		e.preventDefault();
		const invalid = newAccountError({ login: advLogin, password: password, confirm: passwordConfirm });
		if (invalid) {
			setError(t(invalid.key, invalid.params));
			return;
		}
		setError("");
		try {
			const id = bytesToHex(getPublicKey(privKey));
			const loginName = advLogin.trim();
			await encryptAndStore(privKey, password, id, { login: loginName }, mnemonic || undefined);
			await enterApp(id, loginName, privKey);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	// ── Простые/переходные состояния — сфокусированный центрированный экран,
	// без сайдбар-сетки (нечего показывать рядом, отвлекало бы). ──────────────
	if (step === "loading") return <LoadingStep />;

	if (step === "db-error") return <DbErrorStep dbErrorIncompatible={dbErrorIncompatible} handleResetDatabase={handleResetDatabase} />;

	if (step === "create-account") return <CreateAccountStep header={renderAuthHeader()} error={error} regLogin={regLogin} regPassword={regPassword} regPasswordConfirm={regPasswordConfirm} setRegLogin={setRegLogin} setRegPassword={setRegPassword} setRegPasswordConfirm={setRegPasswordConfirm} onSubmit={handleRegisterSubmit} onBack={() => { setError(""); setStep("main"); }} />;

	if (step === "create-generate") return <CreateGenerateStep header={renderAuthHeader()} mnemonic={mnemonic} onBack={() => { setError(""); setStep("create-account"); }} onNext={() => { setError(""); setCheckAnswers(["", "", ""]); setStep("create-confirm"); }} />;

	if (step === "create-confirm") return <CreateConfirmStep header={renderAuthHeader()} answers={checkAnswers} error={error} indices={checkIndices} mnemonic={mnemonic} pendingLogin={pendingLogin} regPassword={regPassword} enterApp={enterApp} setAnswers={setCheckAnswers} setError={setError} setPrivKey={setPrivKey} onBack={() => { setError(""); setStep("create-generate"); }} onShowPhrase={() => { setError(""); setStep("create-generate"); }} />;

	if (step === "import-mnemonic") return <ImportMnemonicStep header={renderAuthHeader()} error={error} importInput={importInput} setError={setError} setImportInput={setImportInput} setMnemonic={setMnemonic} setPrivKey={setPrivKey} setStep={setStep} />;

	if (step === "import-key") return <ImportKeyStep header={renderAuthHeader()} error={error} importInput={importInput} setError={setError} setImportInput={setImportInput} setPrivKey={(k) => { setMnemonic(""); setPrivKey(k); }} setStep={setStep} />;

	if (step === "advanced-password") return <AdvancedPasswordStep header={renderAuthHeader()} advLogin={advLogin} error={error} handleAdvancedPasswordSubmit={handleAdvancedPasswordSubmit} keyPath={!mnemonic} password={password} passwordConfirm={passwordConfirm} setAdvLogin={setAdvLogin} setPassword={setPassword} setPasswordConfirm={setPasswordConfirm} onBack={() => { setError(""); setStep(mnemonic ? "import-mnemonic" : "import-key"); }} />;

	// ── step === "main" — собственно стартовый экран ─────────────────────────
	const openAccount = accounts.find((a) => a.id === openLoginForId);
	const rememberedId = getRememberedAccountId();

	// Макет А2 (2026-10-11) — пока идёт разговор, комната занимает весь экран:
	// сайтовые шапка и футер не рисуются. false в их слотах держит позиции
	// детей, чтобы <main> с Quick не перемонтировался (это закрыло бы комнату).
	const inRoom = mainView === "temp-chat" && activeRoomSummary.value !== null;

	// «Скачать» — одна строка под систему посетителя: для телефона Android/компьютера — что есть
	// приложение, для iPhone — что Уголок ставится на экран «Домой».
	const downloadHint =
		__TARGET__ === "web" && visitorPlatform !== "other" ? (
			<button type="button" class="btn btn--quiet unlock-download-hint" onClick={() => setMainView("download")}>
				{visitorPlatform === "ios" ? t("unlock.main.downloadHintIos") : t("unlock.main.downloadHint", { platform: t(`download.platform.${visitorPlatform}.title`) })}
			</button>
		) : null;

	return (
		<div class={inRoom ? "screen auth-layout auth-layout--room" : `screen auth-layout ${lightClass()}`}>
			{!inRoom && renderAuthHeader()}

			<main class={inRoom ? "main" : "main start-dust"}>
				{mainView === "home" && accounts.length === 0 && (
					<div class="unlock-home start-home stack" style={{ "--gap": "var(--space-l)" }}>
						<section class="hero-section">
							<h1>{t("unlock.main.hero.title")}</h1>
							<p class="hero-lead">{t("unlock.main.hero.lead")}</p>
						</section>

						{/* Два больших пути: «впервые» (главный — тёплая плитка) и «уже есть аккаунт». */}
						<div class="start-tiles">
							<button type="button" class="start-tile start-tile--main" onClick={() => openFlow("create")}>
								<span class="start-tile__icon" aria-hidden="true">
									<IconVault />
								</span>
								<span class="start-tile__text">
									<strong>{t("unlock.start.firstTitle")}</strong>
									<span class="start-tile__sub">{t("unlock.start.firstText")}</span>
								</span>
								<IconArrowRight class="icon start-tile__go" aria-hidden="true" />
							</button>
							<button type="button" class="start-tile" onClick={() => openFlow("restore")}>
								<span class="start-tile__icon" aria-hidden="true">
									<IconKey />
								</span>
								<span class="start-tile__text">
									<strong>{t("unlock.start.haveTitle")}</strong>
									<span class="start-tile__sub">{t("unlock.start.haveText")}</span>
								</span>
								<IconArrowRight class="icon start-tile__go" aria-hidden="true" />
							</button>
						</div>

						<button type="button" class="quick-row" onClick={() => setMainView("temp-chat")}>
							<IconMicrophone aria-hidden="true" />
							{t("unlock.start.quickLink")}
						</button>

						{downloadHint}
					</div>
				)}

				{mainView === "home" && accounts.length > 0 && (
					<div class="unlock-home stack" style={{ "--gap": "var(--space-m)" }}>
						<section class="hero-section">
							<h1>{t("unlock.main.hero.titleBack")}</h1>
						</section>

						<section class="card unlock-card stack" style={{ "--gap": "var(--space-m)" }}>
							<div class="stack" style={{ "--gap": "var(--space-m)" }}>
								<div class="unlock-card-header stack" style={{ "--gap": "var(--space-3xs)" }}>
									<h2>{t("unlock.main.accountsWidget.title")}</h2>
								</div>
								<ul class="accounts-list stack" style={{ "--gap": "var(--space-2xs)" }} aria-label={t("unlock.main.accountsWidget.ariaLabel")}>
									{accounts.map((acc) => {
										const meta = lastUnlockLabel(acc.lastUnlockAt);
										return (
											<li key={acc.id}>
												<button
													type="button"
													class="account-picker-btn row"
													style={{ "--gap": "var(--space-s)", "--align": "center" }}
													aria-current={openLoginForId === acc.id ? "true" : undefined}
													aria-pressed={openLoginForId === acc.id}
													onClick={() => openLoginFor(acc.id)}
												>
													<Avatar src={acc.avatar} name={acc.login || acc.id} size="xl" />
													<span class="account-info stack" style={{ "--gap": "2px", "--align": "start", minWidth: 0, flex: 1 }}>
														<span class="account-name">{acc.login || acc.id.slice(0, 16) + "…"}</span>
														{meta && <span class="account-meta">{meta}</span>}
													</span>
													{acc.id === rememberedId && <span class="unlock-recent-badge t-hint">{t("unlock.main.recentBadge")}</span>}
												</button>
											</li>
										);
									})}
								</ul>
								{openAccount && (
									<form class="auth-form stack" style={{ "--gap": "var(--space-s)" }} onSubmit={handleLoginSubmit}>
										<div class="form-group">
											<label for="login-password">{t("unlock.main.loginForm.passwordLabel")}</label>
											<input id="login-password" ref={passwordInputRef} type="password" autocomplete="current-password" value={loginPassword} onInput={(e) => setLoginPassword(e.currentTarget.value)} aria-describedby="login-password-hint" />
											<small id="login-password-hint" class="t-hint">{t("unlock.main.loginForm.deviceHint")}</small>
										</div>
										{error && (
											<p role="alert" class="start-error">
												{error}
											</p>
										)}
										<button type="submit" class="btn btn--primary btn--lg btn-block">
											{t("unlock.main.loginForm.submitButton", { appName: t("app.name") })}
										</button>
									</form>
								)}
							</div>
						</section>

						{/* Вернувшемуся — вход главный; остальные пути тихими ссылками под ним. */}
						<div class="start-links">
							<button type="button" class="start-quiet-link" onClick={() => openFlow("create")}>
								{t("unlock.start.returning.create")}
							</button>
							<button type="button" class="start-quiet-link" onClick={() => openFlow("restore")}>
								{t("unlock.start.returning.restore")}
							</button>
						</div>

						<button type="button" class="quick-row" onClick={() => setMainView("temp-chat")}>
							<IconMicrophone aria-hidden="true" />
							{t("unlock.start.quickLink")}
						</button>

						{downloadHint}
					</div>
				)}
				{mainView === "temp-chat" && <Quick onExit={() => setMainView("home")} />}
				{mainView === "help" && <HelpContent />}
				{mainView === "download" && <DownloadContent />}
			</main>

			{!inRoom && <SiteFooter status={mainView === "home" ? <StartStatus /> : null} />}
		</div>
	);
}
