import { useState, useEffect, useId } from "preact/hooks";
import { resetQuotaForServerChange } from "../signals/quota.js";
import { currentUser, privKeySig, dbKeySig, lock } from "../signals/auth.js";
import {
	loadUiSettings,
	saveUiSettings,
	addRelayUrl,
	removeRelayUrl,
	setRelayRole,
	addBlossomUrl,
	removeBlossomUrl,
	setActiveBlossomUrl,
	pairSelfHostedServer,
	unpairSelfHostedServer,
	selfHostedApplyNotice,
	SelfHostedFingerprintMismatchError,
} from "../../domain/settings/ui-settings.js";
import { publish, reconnectWithNewSettings } from "../signals/transport.js";
import { setPairedRelayUrl } from "../signals/paired-relay.js";
import { decodePairingCode, fetchAgentStatus } from "../../domain/selfhost/pairing.js";
import { getSelfHostedTurnSnapshot, resolveCallIceServers, selfHostedTurnHost } from "../../domain/settings/bootstrap-endpoints.js";
import { turnServiceView } from "../../domain/settings/selfhost-turn-status.js";
import {
	getConnectedMediaPath,
	onConnectedMediaPath,
	connectedMediaPathView,
	hostFromIceUrl,
	getConnectedCallPeer,
	onConnectedCallPeer,
	getActiveCallPeerConnection,
	mediaPathFromStats,
	recordConnectedMediaPath,
} from "../../domain/calls/call-media-path.js";
import { getPeerLastSeenAt, onPeerPresence } from "../../domain/messaging/peer-presence.js";
import { isPresenceFresh } from "../../domain/messaging/session-presence.js";
import { instancePushUrl } from "../../domain/push/selfhost-bridge.js";
import { rebindPushToActiveBridge } from "../../domain/push/registration.js";
import { requestNotificationPermission, NOTIFICATION_LEVELS } from "../../domain/notifications/notifier.js";
import { contacts, refreshContacts } from "../signals/contacts.js";
import { listOwnedChannels, listSubscribedChannels } from "../../domain/content/channel.js";
import { ContactIdentity } from "./contacts.jsx";
import { AUTO_DOWNLOAD_MODES, DEFAULT_AUTO_DOWNLOAD_MODE, setAutoDownloadMode } from "../../domain/files/background-download.js";
import { DEFAULT_CUSTOM_PALETTE, applyCustomPalette } from "../theme/palette-apply.js";
import { COFFEE_PALETTE } from "../theme/palette-presets.js";
import { SCALE_OPTIONS, applyUiScale } from "../theme/ui-scale.js";
import { applyThemeMode } from "../theme/theme-mode.js";
import { SUPPORTED_LOCALES, setLocale, t, errorMessage } from "../signals/i18n.js";
import { isPerfTraceEnabled, getPerfLog, readControllerCounters } from "../../domain/media/perf-trace.js";
import { getPlatform } from "../../platform/index.js";
import { isPushSupported, isPushEnabled, enablePushForAccount, disablePushEverywhere } from "../../domain/push/registration.js";
import { bytesToB64, isBiometricCancel, setCallUnlockDeclined, warmCallMicrophone } from "../../domain/auth/call-unlock.js";
import Screen from "../components/screen.jsx";
import IconTrash from "../icons/trash.jsx";
import IconPlus from "../icons/plus.jsx";
import IconBell from "../icons/bell.jsx";
import IconServer from "../icons/server.jsx";
import IconShield from "../icons/shield.jsx";
import IconCheckCircleFill from "../icons/check-circle-fill.jsx";
import IconWarning from "../icons/warning.jsx";
import StoragePanel from "../components/storage-panel.jsx";
import WebhookPanel from "../components/webhook-panel.jsx";
import { place, noteSavedHome, setSessionHome } from "../signals/place.js";
import { HOME_PLACES, effectiveHomeKind, normalizeHomePlace } from "../../domain/settings/home-place.js";
import IconPower from "../icons/power.jsx";
import IconChevronDown from "../icons/chevron-down.jsx";

// Этап 47 — уровень уведомления как единый select (упорядоченная шкала off/badge/
// popup/sound, DESIGN.md), не 3 независимых чекбокса.
const LEVEL_LABEL_KEYS = {
	off: "settings.level.off",
	badge: "settings.level.badge",
	popup: "settings.level.popup",
	sound: "settings.level.sound",
};

const DEFAULT_SENTINEL = "__default__";

// Шестнадцать стартовых точек «Вида»: от тёплых (терракота, янтарь, песок) через зелёно-
// голубые к холодным и ягодным. Любой hue допустим: служебные тона сами отходят от
// акцента (palette-generator.js serviceHue); подписи — ключи settings.palettePresets.*.
// cNeutral пресет не трогает. Остальной круг — слайдер «Настроить». swatch — только кружок.
const PALETTE_PRESETS = [
	{ id: "coffee", hue: COFFEE_PALETTE.accentHue, cNeutral: COFFEE_PALETTE.cNeutral, swatch: "oklch(0.57 0.146 52)" },
	{ id: "terracotta", hue: 45 },
	{ id: "amber", hue: 55 },
	{ id: "sand", hue: 65 },
	{ id: "olive", hue: 115 },
	{ id: "teal", hue: 172 },
	{ id: "sky", hue: 196 },
	{ id: "steel", hue: 215 },
	{ id: "blue", hue: 260 },
	{ id: "indigo", hue: 272 },
	{ id: "violet", hue: 284 },
	{ id: "lavender", hue: 296 },
	{ id: "purple", hue: 308 },
	{ id: "amethyst", hue: 320 },
	{ id: "magenta", hue: 332 },
	{ id: "pink", hue: 356 },
	{ id: "ink", hue: 255, swatch: "oklch(0.28 0.03 255)" },
];

// customPalette — всегда {cNeutral, accentHue}, никогда null (вызывающий код
// settings.jsx уже подставляет DEFAULT_CUSTOM_PALETTE). onChange(next) — при
// клике по пресету/движении любого слайдера.
function PaletteSection({ customPalette, onChange }) {
	const instanceId = useId();

	return (
		<div class="palette-section stack" style={{ "--gap": "var(--space-s)" }}>
			<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
				<p class="set-label">{t("settings.accentColorTitle")}</p>
				<p class="t-hint">{t("settings.viewSectionHint")}</p>
			</div>
			{/* Было: пятнадцать <button>, то есть пятнадцать заливок акцентным
			    цветом, и внутри каждой кружок нужного оттенка плюс подпись.
			    Цвет, который выбираешь, конкурировал с цветом кнопки, на
			    которой он нарисован. Теперь образец САМ является кнопкой;
			    подписи убраны — "олива" и "бирюза" не сообщают ничего сверх
			    видимого цвета, а aria-label несёт то же для screen reader'а. */}
			<div class="swatch-grid row" style={{ "--gap": "var(--space-2xs)" }} role="group" aria-label={t("settings.accentColorTitle")}>
				{PALETTE_PRESETS.map((p) => (
					<button
						key={p.id}
						type="button"
						class="swatch"
						aria-pressed={customPalette.accentHue === p.hue && (p.cNeutral === undefined || customPalette.cNeutral === p.cNeutral)}
						aria-label={t(`settings.palettePresets.${p.id}`)}
						title={t(`settings.palettePresets.${p.id}`)}
						onClick={() => onChange({ cNeutral: p.cNeutral ?? customPalette.cNeutral, accentHue: p.hue })}
					>
						<span style={{ background: p.swatch ?? `oklch(0.6 0.12 ${p.hue})` }} />
					</button>
				))}
			</div>

			<Disclosure summary={t("settings.paletteCustomizeButton")}>
				<SetRow label={t("settings.paletteHueLabel")}>
					<input
						id={`${instanceId}-palette-hue`}
						class="set-row__control"
						type="range"
						min="0"
						max="359"
						step="1"
						value={customPalette.accentHue}
						onInput={(e) => onChange({ cNeutral: customPalette.cNeutral, accentHue: Number(e.currentTarget.value) })}
					/>
				</SetRow>
				<SetRow label={t("settings.paletteNeutralChromaLabel")}>
					<input
						id={`${instanceId}-palette-cneutral`}
						class="set-row__control"
						type="range"
						min="0"
						max="0.035"
						step="0.001"
						value={customPalette.cNeutral}
						onInput={(e) => onChange({ cNeutral: Number(e.currentTarget.value), accentHue: customPalette.accentHue })}
					/>
				</SetRow>
			</Disclosure>
		</div>
	);
}

// Один select для дефолта категории/подкатегории (только 4 уровня, без "по умолчанию").
function LevelSelect({ id, value, onChange, disabled }) {
	return (
		<select id={id} class="set-row__control" value={value} disabled={disabled} onChange={(e) => onChange(e.currentTarget.value)}>
			{NOTIFICATION_LEVELS.map((level) => (
				<option key={level} value={level}>
					{t(LEVEL_LABEL_KEYS[level])}
				</option>
			))}
		</select>
	);
}

// Select для per-entity override — 5-й вариант "По умолчанию" сверху (найденный
// пользователем принцип: пустой override не создаётся, пока строку явно не тронули).
function OverrideSelect({ id, override, onChange, disabled }) {
	return (
		<select id={id} class="set-row__control" value={override ?? DEFAULT_SENTINEL} disabled={disabled} onChange={(e) => onChange(e.currentTarget.value === DEFAULT_SENTINEL ? undefined : e.currentTarget.value)}>
			<option value={DEFAULT_SENTINEL}>{t("settings.level.default")}</option>
			{NOTIFICATION_LEVELS.map((level) => (
				<option key={level} value={level}>
					{t(LEVEL_LABEL_KEYS[level])}
				</option>
			))}
		</select>
	);
}

// CONTRACTS.md, этап 34 — пользователь: "в профиль необходимо добавить возможность
// добавления и переключения на другие relay сервера". Blossom — тот же паттерн, без
// переподключения (URL читается per-upload, не держит постоянное соединение).
function ServerListEditor({ title, urlPlaceholder, urls, activeUrl, onAdd, onRemove, onSetActive, busy }) {
	const [newUrl, setNewUrl] = useState("");
	const [error, setError] = useState("");

	async function handleAdd(e) {
		e.preventDefault();
		const trimmed = newUrl.trim();
		if (!trimmed) return;
		setError("");
		try {
			await onAdd(trimmed);
			setNewUrl("");
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	async function runAction(fn) {
		setError("");
		try {
			await fn();
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	return (
		<section class="stack" style={{ "--gap": "var(--space-2xs)" }} aria-labelledby={`srv-${title}`}>
			<h3 id={`srv-${title}`} class="t-title">
				{title}
			</h3>
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			<ul role="list" class="srv__list stack" style={{ "--gap": "var(--space-2xs)" }}>
				{urls.map((url) => (
					<li key={url} class="srv__item row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
						<span class="srv__url">{url}</span>
						{url === activeUrl && <span class="badge-on">{t("profile.server.activeLabel")}</span>}
						{url !== activeUrl && (
							<button type="button" class="btn btn--secondary" disabled={busy} onClick={() => runAction(() => onSetActive(url))}>
								{t("profile.server.makeActiveButton")}
							</button>
						)}
						<button
							type="button"
							class="icon-btn"
							disabled={busy}
							onClick={() => runAction(() => onRemove(url))}
							aria-label={t("profile.server.deleteAria", { url })}
						>
							<IconTrash />
						</button>
					</li>
				))}
				{urls.length === 0 && (
					<li style={{ color: "var(--muted)" }} class="srv__item">
						{t("profile.server.emptyList")}
					</li>
				)}
			</ul>
			<form class="srv__add row" style={{ "--gap": "var(--space-2xs)" }} onSubmit={handleAdd}>
				<label class="visually-hidden" for={`${title}-new-url`}>
					{t("profile.server.addLabel")}
				</label>
				<input
					id={`${title}-new-url`}
					type="text"
					placeholder={urlPlaceholder}
					value={newUrl}
					onInput={(e) => setNewUrl(e.currentTarget.value)}
				/>
				<button type="submit" class="btn btn--secondary" disabled={busy || !newUrl.trim()}>
					<IconPlus /> {t("common.add")}
				</button>
			</form>
		</section>
	);
}

// Этап 58 — мультирелейный транспорт: relayUrls теперь {url,read,write}[],
// "один активный" не имеет смысла при одновременной работе с несколькими
// (CONTRACTS.md/DESIGN.md, этап 58). Blossom остаётся single-active
// (ServerListEditor выше, без изменений) — это отдельный, более поздний
// вопрос (этап 62/63), не путать.
function RelayListEditor({ urls, onAdd, onRemove, onSetRole, busy }) {
	const [newUrl, setNewUrl] = useState("");
	const [error, setError] = useState("");

	async function handleAdd(e) {
		e.preventDefault();
		const trimmed = newUrl.trim();
		if (!trimmed) return;
		setError("");
		try {
			await onAdd(trimmed);
			setNewUrl("");
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	async function runAction(fn) {
		setError("");
		try {
			await fn();
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	return (
		<section class="stack" style={{ "--gap": "var(--space-2xs)" }} aria-labelledby="srv-relay">
			<h3 id="srv-relay" class="t-title">
				{t("profile.relay.heading")}
			</h3>
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			<ul role="list" class="srv__list stack" style={{ "--gap": "var(--space-2xs)" }}>
				{urls.map((r) => (
					<li key={r.url} class="srv__item row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
						<span class="srv__url">{r.url}</span>
						<label>
							<input
								type="checkbox"
								checked={r.read}
								disabled={busy}
								onChange={(e) => runAction(() => onSetRole(r.url, { read: e.currentTarget.checked, write: r.write }))}
							/>
							{t("profile.relay.readLabel")}
						</label>
						<label>
							<input
								type="checkbox"
								checked={r.write}
								disabled={busy}
								onChange={(e) => runAction(() => onSetRole(r.url, { read: r.read, write: e.currentTarget.checked }))}
							/>
							{t("profile.relay.writeLabel")}
						</label>
						<button
							type="button"
							class="icon-btn"
							disabled={busy}
							onClick={() => runAction(() => onRemove(r.url))}
							aria-label={t("profile.server.deleteAria", { url: r.url })}
						>
							<IconTrash />
						</button>
					</li>
				))}
				{urls.length === 0 && (
					<li style={{ color: "var(--muted)" }} class="srv__item">
						{t("profile.server.emptyList")}
					</li>
				)}
			</ul>
			<form class="srv__add row" style={{ "--gap": "var(--space-2xs)" }} onSubmit={handleAdd}>
				<label class="visually-hidden" for="relay-new-url">
					{t("profile.server.addLabel")}
				</label>
				<input id="relay-new-url" type="text" placeholder="wss://relay.example.com" value={newUrl} onInput={(e) => setNewUrl(e.currentTarget.value)} />
				<button type="submit" class="btn btn--secondary" disabled={busy || !newUrl.trim()}>
					<IconPlus /> {t("common.add")}
				</button>
			</form>
		</section>
	);
}

// Этап 63, И3 — экран сопряжения с self-hosted инстансом (agent/install.sh).
// Вставка пейринг-кода ДЕКОДИРУЕТСЯ и ПРОВЕРЯЕТСЯ живым запросом /status
// ДО сохранения (pairSelfHostedServer) — не сохраняем то, до чего не смогли
// достучаться (частая причина отказа — пользователь ещё не открыл https://
// host:port/ в отдельной вкладке и не принял самоподписанный сертификат,
// см. CONTRACTS.md "Этап 63, И3": браузер не даёт JS проверить TLS-
// сертификат напрямую, единственный реальный путь — штатный browser-flow).
function ownTurnHosts(turnSnap) {
	const hosts = [];
	const paired = selfHostedTurnHost();
	if (paired) hosts.push(paired);
	for (const uri of turnSnap?.uris ?? []) {
		const host = hostFromIceUrl(uri);
		if (host) hosts.push(host);
	}
	return hosts;
}

function SelfHostedTurnPanel({ status, turnSnap, peerRows, mediaPath }) {
	const hosts = ownTurnHosts(turnSnap);
	const serviceView = turnServiceView({
		services: status?.services,
		turnSnap,
		mediaPath,
		ownHosts: hosts,
	});
	const uris = (turnSnap?.uris || []).join(", ");
	let clientLine = t("profile.selfHosted.turnClientUnchecked");
	if (turnSnap?.active && turnSnap.status === "ok" && uris) clientLine = t("profile.selfHosted.turnClientOk", { uris });
	else if (turnSnap?.active && turnSnap.status === "unavailable") clientLine = t("profile.selfHosted.turnClientUnavailable");
	const onServer = peerRows.filter((row) => row.onInstance);
	const offServer = peerRows.filter((row) => !row.onInstance);
	const mediaView = connectedMediaPathView(mediaPath, hosts);
	const mediaBeforeCall = mediaView.key === "profile.selfHosted.turnMediaNote";
	// После соединённого звонка плашка «звонок не пройдёт» врёт: разговор уже
	// прошёл. Список без сессии остаётся, абсолютная фраза — нет.
	return (
		<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
			<h4 class="t-title">{t("profile.selfHosted.turnHeading")}</h4>
			<p>
				{t(serviceView.key, serviceView.vars)}
				{serviceView.down ? ` ${t("profile.selfHosted.turnServiceDown")}` : ""}
			</p>
			<p>{clientLine}</p>
			<p style={mediaBeforeCall ? { color: "var(--muted)", fontSize: "0.85em" } : undefined}>{t(mediaView.key, mediaView.vars)}</p>
			<p>{t("profile.selfHosted.turnPeerRule")}</p>
			{peerRows.length === 0 ? (
				<p style={{ color: "var(--muted)" }}>{t("profile.selfHosted.turnPeersNone")}</p>
			) : (
				<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<p>{t("profile.selfHosted.turnPeersOn")}</p>
					{onServer.length === 0 ? (
						<p style={{ color: "var(--muted)" }}>{t("profile.selfHosted.turnPeersOnEmpty")}</p>
					) : (
						onServer.map((row) => <ContactIdentity key={row.pk} pubkey={row.pk} />)
					)}
					{offServer.length === 0 ? (
						<p style={{ color: "var(--muted)" }}>{t("profile.selfHosted.turnPeersOffEmpty")}</p>
					) : (
						<>
							{mediaBeforeCall && <p>{t("profile.selfHosted.turnPeersOff")}</p>}
							{offServer.map((row) => <ContactIdentity key={row.pk} pubkey={row.pk} />)}
						</>
					)}
				</div>
			)}
		</div>
	);
}

function SelfHostedSection({ ownerPubkey, privKey, dbKey, settings, onChanged }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [code, setCode] = useState("");
	const [status, setStatus] = useState(null);
	const [endpointNotice, setEndpointNotice] = useState(null);
	const [turnSnap, setTurnSnap] = useState(null);
	const [peerRows, setPeerRows] = useState([]);
	const [mediaPath, setMediaPath] = useState(getConnectedMediaPath);
	const [statusReread, setStatusReread] = useState(false);
	const contactIds = contacts.value;

	async function loadTurnAndPeers(isCancelled = () => false) {
		if (!settings?.selfHostedServer) return;
		if (settings.selfHostedServer.ownTurn === true) {
			try {
				await resolveCallIceServers();
			} catch {
				// ниже останется статус «креды не получены» или «ещё не спрашивали»
			}
		}
		if (isCancelled()) return;
		setTurnSnap(getSelfHostedTurnSnapshot());
		const now = Math.floor(Date.now() / 1000);
		const callPeer = getConnectedCallPeer();
		const rows = [];
		for (const pk of contactIds) {
			const seen = await getPeerLastSeenAt(ownerPubkey, pk);
			if (isCancelled()) return;
			const onInstance = isPresenceFresh(seen, now) || (!!callPeer && String(pk).toLowerCase() === callPeer);
			rows.push({ pk, onInstance });
		}
		setPeerRows(rows);
	}

	async function readLiveCallPath() {
		const current = getConnectedMediaPath();
		if (current && current.kind !== "unread") return;
		const live = getActiveCallPeerConnection();
		if (!live || live.closed || typeof live.getStats !== "function") return;
		try {
			const path = mediaPathFromStats(await live.getStats());
			if (path) recordConnectedMediaPath({ ...path, seq: (current?.seq ?? 0) + 1 });
		} catch {
			// кнопка всё равно перечитывает список сессий
		}
	}

	useEffect(() => {
		if (!settings?.selfHostedServer) return undefined;
		let cancel = false;
		let generation = 0;
		const reload = () => {
			const ticket = ++generation;
			void loadTurnAndPeers(() => cancel || ticket !== generation);
		};
		reload();
		const stopPath = onConnectedMediaPath((path) => {
			setMediaPath(path);
			reload();
		});
		const stopPeer = onConnectedCallPeer(reload);
		const stopPresence = onPeerPresence(reload);
		const onVisible = () => {
			if (document.visibilityState === "visible") {
				setMediaPath(getConnectedMediaPath());
				reload();
			}
		};
		document.addEventListener("visibilitychange", onVisible);
		setMediaPath(getConnectedMediaPath());
		return () => {
			cancel = true;
			stopPath();
			stopPeer();
			stopPresence();
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [settings?.selfHostedServer?.host, settings?.selfHostedServer?.port, ownerPubkey, contactIds.join("|")]);

	async function attemptPair(force) {
		setError("");
		setEndpointNotice(null);
		setBusy(true);
		try {
			const pairing = decodePairingCode(code.trim());
			const agentStatus = await fetchAgentStatus(pairing);
			const push = instancePushUrl(agentStatus, pairing);
			const applied = await pairSelfHostedServer(
				ownerPubkey,
				privKey,
				dbKey,
				push ? { ...pairing, push } : pairing,
				publish,
				{ force, status: agentStatus },
			);
			setEndpointNotice(selfHostedApplyNotice(applied));
			if (applied.relay) setPairedRelayUrl(applied.relay);
			try {
				await rebindPushToActiveBridge(ownerPubkey, privKey, dbKey);
			} catch {
				// сопряжение уже сохранено; следующий вход повторит регистрацию
			}
			setStatus(agentStatus);
			setCode("");
			await onChanged();
			if (applied.blossomChanged) resetQuotaForServerChange();
			if (applied.relayChanged) {
				try {
					await reconnectWithNewSettings(ownerPubkey, privKey, dbKeySig.value);
				} catch (err) {
					setError(errorMessage(err));
				}
			}
		} catch (err) {
			if (err instanceof SelfHostedFingerprintMismatchError) {
				const confirmed = window.confirm(t("profile.selfHosted.fingerprintMismatchConfirm"));
				if (confirmed) {
					setBusy(false);
					await attemptPair(true);
					return;
				}
				setError(t("profile.selfHosted.pairingCancelled"));
			} else {
				setError(errorMessage(err));
			}
		} finally {
			setBusy(false);
		}
	}

	async function handlePairSubmit(e) {
		e.preventDefault();
		if (!code.trim() || busy) return;
		await attemptPair(false);
	}

	async function handleUnpair() {
		if (!window.confirm(t("profile.selfHosted.unpairConfirm"))) return;
		setBusy(true);
		setError("");
		try {
			const dropped = await unpairSelfHostedServer(ownerPubkey, privKey, dbKey, publish);
			setPairedRelayUrl("");
			try {
				await rebindPushToActiveBridge(ownerPubkey, privKey, dbKey);
			} catch {
				// отсоединение уже сохранено; следующий вход вернёт официальный мост
			}
			setStatus(null);
			setEndpointNotice(null);
			await onChanged();
			if (dropped?.blossomChanged) resetQuotaForServerChange();
			if (dropped?.relayChanged) {
				try {
					await reconnectWithNewSettings(ownerPubkey, privKey, dbKeySig.value);
				} catch (err) {
					setError(errorMessage(err));
				}
			}
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	async function handleRefreshStatus() {
		if (!settings?.selfHostedServer) return;
		setBusy(true);
		setError("");
		try {
			try {
				setStatus(await fetchAgentStatus(settings.selfHostedServer));
			} catch (err) {
				setError(errorMessage(err));
			}
			await loadTurnAndPeers();
			await readLiveCallPath();
			setMediaPath(getConnectedMediaPath());
			setStatusReread(true);
		} finally {
			setBusy(false);
		}
	}

	if (!settings) return null;
	const paired = settings.selfHostedServer;

	return (
		<section class="stack" style={{ "--gap": "var(--space-2xs)" }} aria-labelledby="selfhost-heading">
			<h3 id="selfhost-heading" class="t-title">
				{t("profile.selfHosted.heading")}
			</h3>
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			{paired ? (
				<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<p>
						{t("profile.selfHosted.connectedLabel")}{" "}
						<strong>
							{paired.host}:{paired.port}
						</strong>
					</p>
					<p style={{ color: "var(--muted)", fontSize: "0.85em" }}>{t("profile.selfHosted.fingerprintLabel", { fingerprint: paired.fingerprint })}</p>
					{endpointNotice?.kind === "applied" && (
						<p role="status">
							{t("profile.selfHosted.endpointsApplied", { relay: endpointNotice.relay, blossom: endpointNotice.blossom })}
						</p>
					)}
					{endpointNotice?.kind === "missing" && (
						<p role="alert" style={{ color: "var(--bad)" }}>
							{t("profile.selfHosted.endpointsMissing")}
						</p>
					)}
					{endpointNotice?.kind === "manual" && (
						<div role="alert" class="stack" style={{ "--gap": "var(--space-3xs)", color: "var(--bad)" }}>
							{(endpointNotice.relay || endpointNotice.blossom) && <p>{t("profile.selfHosted.endpointsManualIntro")}</p>}
							{endpointNotice.relay && <p>{t("profile.selfHosted.relayWhere", { url: endpointNotice.relay })}</p>}
							{endpointNotice.blossom && <p>{t("profile.selfHosted.blossomWhere", { url: endpointNotice.blossom })}</p>}
							{endpointNotice.missingRelay && <p>{t("profile.selfHosted.relayMissing")}</p>}
							{endpointNotice.missingBlossom && <p>{t("profile.selfHosted.blossomMissing")}</p>}
						</div>
					)}
					{status && (
						<ul role="list">
							{(status.services || []).map((s) => (
								<li key={s.Service}>
									{s.Service}: {s.State}
								</li>
							))}
						</ul>
					)}
					<SelfHostedTurnPanel status={status} turnSnap={turnSnap} peerRows={peerRows} mediaPath={mediaPath} />
					<div style={{ display: "flex", gap: "var(--space-2xs)", flexWrap: "wrap", alignItems: "center" }}>
						<button type="button" class="btn btn--secondary" disabled={busy} onClick={handleRefreshStatus}>
							{t("profile.selfHosted.refreshStatusButton")}
						</button>
						{statusReread && <span role="status">{t("profile.selfHosted.turnStatusReread")}</span>}
						<button type="button" class="btn btn--secondary" disabled={busy} onClick={handleUnpair}>
							{t("profile.selfHosted.disconnectButton")}
						</button>
					</div>
				</div>
			) : (
				<form class="stack" style={{ "--gap": "var(--space-2xs)" }} onSubmit={handlePairSubmit}>
					<p style={{ color: "var(--muted)" }}>
						{t("profile.selfHosted.instructionsBeforeCode")} <code>install.sh</code> {t("profile.selfHosted.instructionsAfterCode")}
					</p>
					<label class="visually-hidden" for="pairing-code">
						{t("profile.selfHosted.pairingCodeLabel")}
					</label>
					<textarea
						id="pairing-code"
						rows={3}
						placeholder={t("profile.selfHosted.pairingCodePlaceholder")}
						value={code}
						onInput={(e) => setCode(e.currentTarget.value)}
					/>
					<button type="submit" class="btn btn--secondary" disabled={busy || !code.trim()}>
						{t("profile.selfHosted.connectButton")}
					</button>
				</form>
			)}
		</section>
	);
}

function RelayBlossomSection({ ownerPubkey, privKey, dbKey, settings, onChanged }) {
	const [busy, setBusy] = useState(false);

	async function withBusy(fn) {
		setBusy(true);
		try {
			await fn();
			await onChanged();
		} finally {
			setBusy(false);
		}
	}

	return (
		<div class="stack" style={{ "--gap": "var(--space-m)" }}>
			<RelayListEditor
				urls={settings.relayUrls}
				busy={busy}
				onAdd={(url) => withBusy(() => addRelayUrl(ownerPubkey, privKey, dbKey, url, publish))}
				onRemove={(url) => withBusy(() => removeRelayUrl(ownerPubkey, privKey, dbKey, url, publish))}
				onSetRole={(url, role) =>
					withBusy(async () => {
						await setRelayRole(ownerPubkey, privKey, dbKey, url, role, publish);
						await reconnectWithNewSettings(ownerPubkey, privKey, dbKeySig.value);
					})
				}
			/>
			<ServerListEditor
				title={t("profile.blossomServersTitle")}
				urlPlaceholder="https://blossom.example.com"
				urls={settings.blossomUrls}
				activeUrl={settings.activeBlossomUrl}
				busy={busy}
				onAdd={(url) => withBusy(async () => { await addBlossomUrl(ownerPubkey, privKey, dbKey, url, publish); resetQuotaForServerChange(); })}
				onRemove={(url) => withBusy(async () => { await removeBlossomUrl(ownerPubkey, privKey, dbKey, url, publish); resetQuotaForServerChange(); })}
				onSetActive={(url) => withBusy(async () => { await setActiveBlossomUrl(ownerPubkey, privKey, dbKey, url, publish); resetQuotaForServerChange(); })}
			/>
		</div>
	);
}

// Списки релея и Blossom и блок «Свой сервер» на одной вкладке. Раньше у
// каждой секции была своя копия settings, и после сопряжения обновлялся
// только нижний блок: списки оставались прежними, пока человек не уйдёт
// с вкладки. Одна загрузка на родителя — обе секции видят ту же запись.
function NetworkServers({ ownerPubkey, privKey, dbKey }) {
	const [settings, setSettings] = useState(null);

	async function refresh() {
		setSettings(await loadUiSettings(ownerPubkey, dbKey));
	}

	useEffect(() => {
		refresh().catch(() => {});
	}, [ownerPubkey]);

	if (!settings) return null;

	return (
		<>
			<RelayBlossomSection ownerPubkey={ownerPubkey} privKey={privKey} dbKey={dbKey} settings={settings} onChanged={refresh} />
			<SelfHostedSection ownerPubkey={ownerPubkey} privKey={privKey} dbKey={dbKey} settings={settings} onChanged={refresh} />
		</>
	);
}

// Панель раздела. "Настройки" были плоским свитком из девяти <section
// class="stack"> без единой границы, и заголовки в них наследовали шрифт
// текста инлайновым стилем, то есть элементный слой заголовка был выжжен,
// а обратно возвращён только жир. Девять разделов выглядели одинаково;
// это и было главной причиной ощущения "на скорую руку", а не отступы.
// flat — внутри строки настроек: панель без подложки (components/panel.css).
function Panel({ title, hint, icon: Icon, danger, flat, children }) {
	return (
		<section class={`panel${flat ? " panel--flat" : ""}${danger ? " panel--danger" : ""}`}>
			{title && (
				<div class="panel__head">
					<h2 class="panel__title">
						{Icon && <Icon />}
						{title}
					</h2>
					{hint && <p class="panel__hint t-hint">{hint}</p>}
				</div>
			)}
			{children}
		</section>
	);
}

// MEDIA-PERF-TZ-4.md §7/§8 задача D — виден ТОЛЬКО при включённом флаге
// (ugolok:perf=1, обычно через ?perf=1 на экран замера, см. perf-trace.js).
// Отдельный экран диагностики НЕ создан (ТЗ прямо просит не создавать) —
// панель живёт в "Настройки" → "Сеть", рядом с остальным сетевым/
// техническим. Копирует журнал (getPerfLog, ≤200 строк) + счётчик
// controller ok/null (ugolok:perf:sw) — из этих двух чисел (см. §8 ТЗ)
// автор решает, живёт ли Range-путь у реальных пользователей вообще.
function PerfLogExport() {
	const [status, setStatus] = useState("idle"); // idle | copied | manual | empty
	const [manualText, setManualText] = useState("");

	if (!isPerfTraceEnabled()) return null;

	function buildPayload() {
		const counters = readControllerCounters();
		const log = getPerfLog();
		const header = `ugolok:perf:sw controller ok=${counters.ok} null=${counters.null}`;
		if (log.length === 0) return `${header}\n(журнал пуст — откройте несколько картинок/видео с этим флагом включённым)`;
		return [header, ...log].join("\n");
	}

	async function handleCopy() {
		const payload = buildPayload();
		if (navigator.clipboard) {
			try {
				await navigator.clipboard.writeText(payload);
				setStatus("copied");
				return;
			} catch {
				// приватный режим/отказ разрешения — фолбэк на textarea ниже
			}
		}
		setManualText(payload);
		setStatus("manual");
	}

	return (
		<Panel title={t("settings.perfLogTitle")} hint={t("settings.perfLogHint")}>
			<div class="stack" style={{ "--gap": "var(--space-s)" }}>
				<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
					<button type="button" class="btn btn--secondary rigid" onClick={handleCopy}>
						{t("settings.copyPerfLogButton")}
					</button>
					{status === "copied" && <span class="panel__hint t-hint">{t("settings.perfLogCopied")}</span>}
				</div>
				{status === "manual" && (
					<div class="stack" style={{ "--gap": "var(--space-2xs)" }}>
						<p class="panel__hint t-hint">{t("settings.perfLogManualHint")}</p>
						<textarea
							readOnly
							rows={8}
							style={{ width: "100%", fontFamily: "monospace", fontSize: "0.8em" }}
							value={manualText}
							onClick={(e) => e.currentTarget.select()}
						/>
					</div>
				)}
			</div>
		</Panel>
	);
}

// Э-PUSH П3.4 — «Уведомления в фоне», только Android + сервер настроен на
// push (isPushSupported() уже проверяет оба условия разом). Видимость и
// статус пунктов не кешируются между рендерами панели нарочно просто —
// нет lifecycle-подписки на "приложение вернулось из системных настроек"
// (fix-кнопки уводят в system intent и не возвращают колбэк); пользователь
// видит актуальное состояние по возврату на этот экран (unmount/mount) или
// по кнопке "Обновить".
function PushBackgroundPanel() {
	const [status, setStatus] = useState(null);
	const [enabled, setEnabled] = useState(isPushEnabled());
	const [callUnlock, setCallUnlock] = useState(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const supported = isPushSupported();

	async function refreshStatus() {
		if (!supported) return;
		try {
			setStatus(await getPlatform().push.status());
		} catch {
			setStatus(null);
		}
	}

	useEffect(() => {
		refreshStatus();
		const id = currentUser.value?.id;
		if (!id) return;
		getPlatform().callVault.status(id).then(setCallUnlock).catch(() => setCallUnlock(null));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [supported]);

	async function handleCallUnlockToggle(checked) {
		const id = currentUser.value?.id;
		const key = privKeySig.value;
		if (!id || !key) return;
		setBusy(true);
		setError("");
		try {
			if (checked) {
				setCallUnlockDeclined(id, false);
				await getPlatform().callVault.enroll({
					accountId: id,
					privKeyB64: bytesToB64(key),
					title: t("settings.pushBackground.callUnlockEnrollTitle"),
					subtitle: t("settings.pushBackground.callUnlockEnrollSubtitle"),
					cancel: t("common.cancel"),
				});
				await warmCallMicrophone();
			} else {
				await getPlatform().callVault.clear(id);
			}
		} catch (err) {
			if (!isBiometricCancel(err)) setError(t("settings.pushBackground.actionError"));
		} finally {
			setBusy(false);
			try {
				setCallUnlock(await getPlatform().callVault.status(id));
			} catch {
				setCallUnlock(null);
			}
		}
	}

	if (!supported) return null;

	async function handleToggle(checked) {
		setBusy(true);
		setError("");
		try {
			if (checked) {
				await enablePushForAccount(currentUser.value.id, privKeySig.value, dbKeySig.value);
			} else {
				await disablePushEverywhere(currentUser.value.id, privKeySig.value);
			}
			setEnabled(checked);
		} catch {
			setError(t("settings.pushBackground.actionError"));
		} finally {
			setBusy(false);
			await refreshStatus();
		}
	}

	async function runFix(action) {
		setBusy(true);
		try {
			await action();
		} catch {
			// система сама покажет свой экран/диалог — здесь молчим, ошибка
			// в основном из-за недоступного конкретного intent (fallback уже
			// встроен в сам нативный метод, UgolokPushPlugin.kt)
		} finally {
			setBusy(false);
			await refreshStatus();
		}
	}

	const items = status
		? [
				{
					key: "battery",
					ok: status.batteryExempt,
					label: t("settings.pushBackground.batteryLabel"),
					fix: () => runFix(() => getPlatform().push.openBatterySettings()),
				},
				{
					key: "notifications",
					ok: status.notificationsAllowed,
					label: t("settings.pushBackground.notificationsLabel"),
					fix: () => runFix(() => getPlatform().notifications.requestPermission()),
				},
				{
					key: "fullScreen",
					ok: status.fullScreenAllowed,
					label: t("settings.pushBackground.fullScreenLabel"),
					fix: () => runFix(() => getPlatform().push.requestFullScreenPermission()),
				},
				{
					key: "running",
					ok: status.running,
					label: t("settings.pushBackground.runningLabel"),
					fix: () => runFix(() => enablePushForAccount(currentUser.value.id, privKeySig.value, dbKeySig.value)),
				},
			]
		: [];

	const lastConnectedLabel = status?.lastConnectedAt ? new Date(status.lastConnectedAt).toLocaleString() : t("settings.pushBackground.neverConnected");

	return (
		<Panel title={t("settings.pushBackground.title")} icon={IconShield} hint={t("settings.pushBackground.hint")} flat>
			<div class="stack" style={{ "--gap": "var(--space-m)" }}>
				<label class="set-row">
					<span class="set-row__text">{t("settings.pushBackground.enableLabel")}</span>
					<input type="checkbox" class="toggle" checked={enabled} disabled={busy} onChange={(e) => handleToggle(e.currentTarget.checked)} />
				</label>

				{callUnlock?.available && (
					<label class="set-row">
						<span class="set-row__text">
							<span>{t("settings.pushBackground.callUnlockLabel")}</span>
							<span class="t-hint">{t("settings.pushBackground.callUnlockHint")}</span>
						</span>
						<input type="checkbox" class="toggle" checked={!!callUnlock.enrolled} disabled={busy} onChange={(e) => handleCallUnlockToggle(e.currentTarget.checked)} />
					</label>
				)}

				{error && <p role="alert" class="callout callout--warn">{error}</p>}

				{enabled && (
					<div class="stack" style={{ "--gap": "var(--space-s)" }}>
						<div class="set-list">
							{items.map((item) => (
								<div key={item.key} class="set-row">
									<span class="set-row__text set-row__text--inline">
										{item.ok ? <IconCheckCircleFill aria-hidden="true" /> : <IconWarning aria-hidden="true" />}
										{item.label}
									</span>
									{!item.ok && (
										<button type="button" class="btn btn--secondary rigid" disabled={busy} onClick={item.fix}>
											{t("settings.pushBackground.fixButton")}
										</button>
									)}
								</div>
							))}
						</div>

						<p class="panel__hint t-hint">
							{t("settings.pushBackground.lastConnectedLabel")}: {lastConnectedLabel}
						</p>

						<div class="stack" style={{ "--gap": "var(--space-2xs)" }}>
							<h3 class="t-title">{t("settings.pushBackground.autostartTitle")}</h3>
							<p class="panel__hint t-hint">{t("settings.pushBackground.autostartHint")}</p>
							<button type="button" class="btn btn--secondary rigid" style={{ alignSelf: "flex-start" }} disabled={busy} onClick={() => runFix(() => getPlatform().push.openAutostartSettings())}>
								{t("settings.pushBackground.openAutostartButton")}
							</button>
						</div>

						<p class="panel__hint t-hint">{t("settings.pushBackground.privacyExplanation")}</p>
						<p class="panel__hint t-hint">{t("settings.pushBackground.unlockLimitation")}</p>
					</div>
				)}
			</div>
		</Panel>
	);
}

// Строка настройки: подпись слева, контрол справа. В проекте эта молекула
// была написана руками 46 раз через инлайновый justify-content:
// space-between. Здесь она названа — и вместе с именем получает поведение
// при нехватке ширины: у .set-row__text базис 16rem, поэтому в узком
// контейнере контрол переносится ПОД подпись сам, без запросов к ширине.
// choice — контрол-сегмент: подпись заголовком над ним (components/set-row.css).
function SetRow({ label, hint, choice, children }) {
	return (
		<div class={choice ? "set-row set-row--choice" : "set-row"}>
			<div class="set-row__text">
				<span>{label}</span>
				{hint && <span class="t-hint">{hint}</span>}
			</div>
			{children}
		</div>
	);
}

// Свёрнутый блок с исключениями. Таблицы "уровень на каждый контакт" и
// "на каждый канал" висели на экране развёрнутыми ВСЕГДА: у человека с
// сорока контактами это восемьдесят строк между двумя обычными
// настройками, а четыре колонки селектов на телефон не помещаются в
// принципе. Внутри теперь те же SetRow, а не табличная разметка.
function Disclosure({ summary, children }) {
	return (
		<details class="disclosure">
			<summary>
				<IconChevronDown />
				{summary}
			</summary>
			<div class="disclosure__body">
				{children}
			</div>
		</details>
	);
}

// Мокап пользователя (v0.1, https://ibb.co/WWQNbYJ6) — раздел "Приватность" вне
// скоупа (решение пользователя, CONTRACTS.md/этап 34): presence-протокол и поиск
// пользователей не существуют в архитектуре проекта, это отдельная будущая фича.
export default function Settings() {
	const ownerPubkey = currentUser.value.id;
	const privKey = privKeySig.value;
	const dbKey = dbKeySig.value;

	const [settings, setSettings] = useState(null);
	const [error, setError] = useState("");
	const [myChannels, setMyChannels] = useState([]);
	// НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ (этап 47-довесок): notifications.enabled=true ПО
	// УМОЛЧАНИЮ означает, что handleToggleEnabled (единственное место, запрашивающее
	// разрешение браузера) практически никогда не срабатывает — чекбокс уже включён,
	// пользователю нечего переключать. Разрешение оставалось "default" НАВСЕГДА,
	// всплывашки молча не показывались (showPopup гейтится permission==='granted').
	// Статус — ОТДЕЛЬНОЕ состояние, не производное от settings, чтобы кнопка ниже
	// могла явно предложить запросить его.
	const [browserPermission, setBrowserPermission] = useState(() => globalThis.Notification?.permission ?? "unsupported");
	// ТЗ-04: ссылки «открыть хранилище» из лотка/тарифов открывают нужную вкладку сразу
	const [tab, setTab] = useState(() => (["view", "notifications", "network", "storage", "session"].includes(place.value?.tab) ? place.value.tab : "view"));
	const instanceId = useId();

	// Пункт меню «Сеть» открывает эти же настройки сразу на нужной вкладке: экран уже
	// смонтирован, поэтому useState-инициализатора мало — следим за самим place.
	useEffect(() => {
		const wanted = place.value?.tab;
		if (place.value?.kind === "settings" && ["view", "notifications", "network", "storage", "session"].includes(wanted)) setTab(wanted);
	}, [place.value]);

	useEffect(() => {
		loadUiSettings(ownerPubkey, dbKey).then((loaded) => {
			setSettings(loaded);
			applyCustomPalette(loaded.customPalette);
			applyUiScale(loaded.uiScale);
			setLocale(loaded.language);
		});
		refreshContacts(ownerPubkey);
		// Этап 47 — список каналов ДЛЯ ТАБЛИЦЫ уведомлений: владельческие+подписанные
		// (не "доступные" — там ещё нет права ни на что, уведомлять не о чем), объединены
		// в ОДИН список без дублей (находка пользователя — не плодить список 3 раза).
		Promise.all([listOwnedChannels(ownerPubkey, dbKey), listSubscribedChannels(ownerPubkey, dbKey)]).then(([owned, subscribed]) => {
			setMyChannels([...owned, ...subscribed]);
		});
	}, [ownerPubkey]);

	async function persist(next) {
		setSettings(next);
		try {
			await saveUiSettings(ownerPubkey, privKey, dbKey, next, publish);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	function handlePaletteChange(next) {
		applyCustomPalette(next); // мгновенный визуальный отклик, без ожидания записи в БД
		persist({ ...settings, customPalette: next });
	}

	function handleScaleChange(scaleId) {
		applyUiScale(scaleId);
		persist({ ...settings, uiScale: scaleId });
	}

	// Тема раньше жила ТОЛЬКО в меню учётной записи и переключалась
	// бинарно (toggleThemeMode). В "Настройках" её не было вовсе, хотя
	// это ровно такой же параметр вида, как масштаб и палитра. Здесь —
	// три положения, включая "как в системе" (themeMode: null), которого
	// бинарный тумблер выразить не может. Кнопка в меню остаётся: она
	// переключает быстро, этот сегмент — точно.
	function handleThemeChange(mode) {
		applyThemeMode(mode); // мгновенный отклик, как applyCustomPalette/applyUiScale
		persist({ ...settings, themeMode: mode });
	}

	// Домашняя — про устройство приложения, поэтому здесь, рядом с темой, не в профиле.
	// Экран настроек не закрываем: корень «Назад» обновляется сразу, сам переход
	// случится при следующем входе. Пустые подписки корнем не становятся.
	async function handleHomeChange(value) {
		const next = normalizeHomePlace(value);
		noteSavedHome(next);
		persist({ ...settings, homePlace: next });
		let subscriptionsEmpty = false;
		if (next === "subscriptions") {
			try {
				const list = await listSubscribedChannels(ownerPubkey, dbKey);
				subscriptionsEmpty = list.length === 0;
			} catch {
				subscriptionsEmpty = true;
			}
		}
		setSessionHome(effectiveHomeKind(next, { subscriptionsEmpty }));
	}

	function handleLanguageChange(code) {
		setLocale(code); // мгновенный визуальный отклик, тот же паттерн, что applyCustomPalette
		persist({ ...settings, language: code });
	}

	function handleSendReadReceipts(checked) {
		persist({ ...settings, sendReadReceipts: checked });
	}

	function handleAutoDownloadChange(next) {
		setAutoDownloadMode(next);
		persist({ ...settings, mediaAutoDownload: next });
	}

	async function handleToggleEnabled(checked) {
		if (checked) {
			await handleRequestPermission();
		}
		persist({ ...settings, notifications: { ...settings.notifications, enabled: checked } });
	}

	async function handleRequestPermission() {
		const permission = await requestNotificationPermission();
		setBrowserPermission(permission);
		if (permission !== "granted") {
			setError(t("settings.permissionDeniedError"));
		}
	}

	function handleContactLevel(subcategory, level) {
		persist({
			...settings,
			notifications: { ...settings.notifications, contacts: { ...settings.notifications.contacts, [subcategory]: level } },
		});
	}

	function handleMessagesDefault(level) {
		persist({
			...settings,
			notifications: { ...settings.notifications, messages: { ...settings.notifications.messages, default: level } },
		});
	}

	function handleMessagesOverride(contactPubkey, level) {
		const overrides = { ...settings.notifications.messages.overrides };
		if (level === undefined) delete overrides[contactPubkey];
		else overrides[contactPubkey] = level;
		persist({ ...settings, notifications: { ...settings.notifications, messages: { ...settings.notifications.messages, overrides } } });
	}

	function handleChannelsDefault(subcategory, level) {
		persist({
			...settings,
			notifications: { ...settings.notifications, channels: { ...settings.notifications.channels, [subcategory]: level } },
		});
	}

	function handleChannelOverride(channelId, subcategory, level) {
		const overrides = { ...settings.notifications.channels.overrides };
		const forChannel = { ...overrides[channelId] };
		if (level === undefined) delete forChannel[subcategory];
		else forChannel[subcategory] = level;
		if (Object.keys(forChannel).length === 0) delete overrides[channelId];
		else overrides[channelId] = forChannel;
		persist({ ...settings, notifications: { ...settings.notifications, channels: { ...settings.notifications.channels, overrides } } });
	}

	function handleRepliesLevel(level) {
		persist({ ...settings, notifications: { ...settings.notifications, replies: level } });
	}

	function handleModerationReportsLevel(level) {
		persist({ ...settings, notifications: { ...settings.notifications, moderation: { ...settings.notifications.moderation, reports: level } } });
	}

	// Этап 47-довесок-3 — новая категория: заявка (MLS Welcome) от НЕЗНАКОМЦА,
	// глобальный уровень без per-entity (тот же приём, что replies).
	function handleInboxLevel(level) {
		persist({ ...settings, notifications: { ...settings.notifications, inbox: level } });
	}

	if (!settings) {
		return (
			<Screen title={t("nav.settings")}>
				<p style={{ color: "var(--muted)" }}>{t("settings.loadingSettings")}</p>
			</Screen>
		);
	}

	const n = settings.notifications;

	return (
		<Screen
			title={t("nav.settings")}
			tabs={
				<div class="tabs" role="tablist" aria-label={t("settings.tabsAria")}>
					{["view", "notifications", "network", "storage", "session"].map((id) => (
						<button
							key={id}
							type="button"
							class="tab"
							role="tab"
							aria-selected={tab === id}
							onClick={() => setTab(id)}
						>
							{t(`settings.tabs.${id}`)}
						</button>
					))}
				</div>
			}
		>
			{error && (
				<p role="alert" class="callout callout--bad">
					{error}
				</p>
			)}

			{tab === "view" && (
				<div class="stack" style={{ "--gap": "var(--space-l)" }}>
					<Panel flat>
						<div class="set-list">
							<SetRow label={t("settings.themeLabel")} choice>
								<div class="seg" role="group" aria-label={t("settings.themeLabel")}>
									{[null, "light", "dark"].map((mode) => (
										<button
											key={String(mode)}
											type="button"
											class="seg__opt"
											aria-pressed={settings.themeMode === mode}
											onClick={() => handleThemeChange(mode)}
										>
											{t(`settings.theme.${mode ?? "system"}`)}
										</button>
									))}
								</div>
							</SetRow>

							<SetRow label={t("settings.homeLabel")} hint={t("settings.homeHint")}>
								<select id={`${instanceId}-home`} class="set-row__control" value={settings.homePlace ?? "chat"} onChange={(e) => handleHomeChange(e.currentTarget.value)}>
									{HOME_PLACES.map((id) => (
										<option key={id} value={id}>
											{t(`settings.home.${id}`)}
										</option>
									))}
								</select>
							</SetRow>

							<SetRow label={t("settings.scaleLabel")}>
								<select id={`${instanceId}-scale`} class="set-row__control" value={settings.uiScale} onChange={(e) => handleScaleChange(e.currentTarget.value)}>
									{SCALE_OPTIONS.map((opt) => (
										<option key={opt.id} value={opt.id}>
											{t(`settings.scale.${opt.id}`)}
										</option>
									))}
								</select>
							</SetRow>

							<SetRow label={t("settings.language.label")}>
								<select id={`${instanceId}-language`} class="set-row__control" value={settings.language} onChange={(e) => handleLanguageChange(e.currentTarget.value)}>
									{SUPPORTED_LOCALES.map((locale) => (
										<option key={locale.code} value={locale.code}>
											{locale.nativeName}
										</option>
									))}
								</select>
							</SetRow>

							<label class="set-row">
								<span class="set-row__text">
									{t("settings.sendReadReceiptsLabel")}
									<small class="t-hint">{t("settings.sendReadReceiptsHint")}</small>
								</span>
								<input type="checkbox" class="toggle" checked={settings.sendReadReceipts !== false} onChange={(e) => handleSendReadReceipts(e.currentTarget.checked)} />
							</label>
						</div>

						<PaletteSection customPalette={settings.customPalette ?? DEFAULT_CUSTOM_PALETTE} onChange={handlePaletteChange} />
					</Panel>
				</div>
			)}

			{tab === "notifications" && (
				<div class="stack" style={{ "--gap": "var(--space-l)" }}>
					<Panel title={t("settings.notificationsTitle")} icon={IconBell} flat>
						<label class="set-row">
							<span class="set-row__text">{t("settings.enableNotifications")}</span>
							<input type="checkbox" class="toggle" checked={n.enabled} onChange={(e) => handleToggleEnabled(e.currentTarget.checked)} />
						</label>

						{n.enabled && browserPermission !== "granted" && browserPermission !== "unsupported" && (
							<p role="alert" class="callout callout--warn row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
								<span class="grow">
									{browserPermission === "denied" ? t("settings.browserBlockedNotifications") : t("settings.browserNotAskedNotifications")}
								</span>
								{browserPermission !== "denied" && (
									<button type="button" class="btn btn--warn rigid" onClick={handleRequestPermission}>
										{t("settings.requestPermissionButton")}
									</button>
								)}
							</p>
						)}

						<div class="stack" style={{ "--gap": "var(--space-l)", opacity: n.enabled ? 1 : 0.5 }} inert={!n.enabled || undefined}>
							<div class="stack" style={{ "--gap": "var(--space-s)" }}>
								<h3 class="t-title">{t("nav.contacts")}</h3>
								<div class="set-list">
									<SetRow label={t("settings.newContactRequestsLabel")}>
										<LevelSelect id={`${instanceId}-contacts-newRequests`} value={n.contacts.newRequests} onChange={(l) => handleContactLevel("newRequests", l)} />
									</SetRow>
									<SetRow label={t("settings.requestAcceptedLabel")}>
										<LevelSelect id={`${instanceId}-contacts-accepted`} value={n.contacts.accepted} onChange={(l) => handleContactLevel("accepted", l)} />
									</SetRow>
								</div>
							</div>

							<div class="stack" style={{ "--gap": "var(--space-s)" }}>
								<h3 class="t-title">{t("nav.messages")}</h3>
								<div class="set-list">
									<SetRow label={t("settings.defaultForNewLabel")}>
										<LevelSelect id={`${instanceId}-messages-default`} value={n.messages.default} onChange={handleMessagesDefault} />
									</SetRow>
								</div>
								{contacts.value.length > 0 && (
									<Disclosure summary={t("settings.contactExceptions", { count: contacts.value.length })}>
										<div class="set-list">
											{contacts.value.map((pubkey) => (
												<SetRow key={pubkey} label={<ContactIdentity pubkey={pubkey} />}>
													<OverrideSelect id={`${instanceId}-messages-${pubkey}`} override={n.messages.overrides[pubkey]} onChange={(l) => handleMessagesOverride(pubkey, l)} />
												</SetRow>
											))}
										</div>
									</Disclosure>
								)}
							</div>

							<div class="stack" style={{ "--gap": "var(--space-s)" }}>
								<h3 class="t-title">{t("nav.channels")}</h3>
								<div class="set-list">
									<SetRow label={t("settings.postsDefaultLabel")}>
										<LevelSelect id={`${instanceId}-channels-posts`} value={n.channels.posts} onChange={(l) => handleChannelsDefault("posts", l)} />
									</SetRow>
									<SetRow label={t("settings.commentsDefaultLabel")}>
										<LevelSelect id={`${instanceId}-channels-comments`} value={n.channels.comments} onChange={(l) => handleChannelsDefault("comments", l)} />
									</SetRow>
									<SetRow label={t("settings.chatDefaultLabel")}>
										<LevelSelect id={`${instanceId}-channels-chat`} value={n.channels.chat} onChange={(l) => handleChannelsDefault("chat", l)} />
									</SetRow>
								</div>
								{myChannels.length > 0 && (
									<Disclosure summary={t("settings.channelExceptions", { count: myChannels.length })}>
										<div class="set-list">
											{myChannels.map((c) => (
												<div class="stack" style={{ "--gap": "var(--space-2xs)" }} key={c.id}>
													<span class="t-title">{c.name || t("channels.card.untitled")}</span>
													{["posts", "comments", "chat"].map((sub) => (
														<SetRow key={sub} label={t(`settings.${sub}ColumnHeader`)}>
															<OverrideSelect
																id={`${instanceId}-channels-${c.id}-${sub}`}
																override={n.channels.overrides[c.id]?.[sub]}
																onChange={(l) => handleChannelOverride(c.id, sub, l)}
															/>
														</SetRow>
													))}
												</div>
											))}
										</div>
									</Disclosure>
								)}
							</div>

							<div class="stack" style={{ "--gap": "var(--space-s)" }}>
								<h3 class="t-title">{t("settings.otherSectionTitle")}</h3>
								<div class="set-list">
									<SetRow label={t("settings.replyReceivedLabel")}>
										<LevelSelect id={`${instanceId}-replies`} value={n.replies} onChange={handleRepliesLevel} />
									</SetRow>
									<SetRow label={t("settings.strangerWantsToWriteLabel")}>
										<LevelSelect id={`${instanceId}-inbox`} value={n.inbox} onChange={handleInboxLevel} />
									</SetRow>
									<SetRow label={t("settings.newReportLabel")}>
										<LevelSelect id={`${instanceId}-moderation-reports`} value={n.moderation.reports} onChange={handleModerationReportsLevel} />
									</SetRow>
								</div>
								<p class="callout callout--warn">{t("settings.moderationAlwaysShownHint")}</p>
							</div>
						</div>
					</Panel>

					<PushBackgroundPanel />

					{/* notify-webhook — канал на свой адрес, работает в любом клиенте. */}
					<Panel title={t("settings.webhook.title")} icon={IconBell} hint={t("settings.webhook.hint")} flat>
						<WebhookPanel ownerPubkey={ownerPubkey} privKey={privKey} dbKey={dbKey} />
					</Panel>
				</div>
			)}

			{tab === "network" && (
				<div class="stack" style={{ "--gap": "var(--space-l)" }}>
					{/* Переехало из "Профиля": через что вы работаете — это
					    настройка приложения, а не то, кем вы представляетесь. */}
					<Panel title={t("settings.networkTitle")} hint={t("settings.networkHint")} icon={IconServer}>
						<NetworkServers ownerPubkey={ownerPubkey} privKey={privKey} dbKey={dbKey} />
					</Panel>
					<Panel flat>
						<div class="set-list">
							<div class="set-row set-row--choice set-row--stacked">
								<div class="set-row__text">
									<span>{t("settings.autoDownloadLabel")}</span>
									<span class="t-hint">{t("settings.autoDownloadHint")}</span>
								</div>
								<div class="seg" role="group" aria-label={t("settings.autoDownloadLabel")}>
									{AUTO_DOWNLOAD_MODES.map((m) => (
										<button
											key={m}
											type="button"
											class="seg__opt"
											aria-pressed={(settings.mediaAutoDownload ?? DEFAULT_AUTO_DOWNLOAD_MODE) === m}
											onClick={() => handleAutoDownloadChange(m)}
										>
											{t(`settings.autoDownload.${m}`)}
										</button>
									))}
								</div>
							</div>
						</div>
					</Panel>
					<PerfLogExport />
				</div>
			)}

			{tab === "storage" && (
				<div class="stack" style={{ "--gap": "var(--space-l)" }}>
					{/* ТЗ-03: занятое место (с сервера), журнал загрузок, освобождение места. Именно
					    вкладкой настроек, а не пунктом навигации: `storage` там уже занят «Файлами». */}
					<Panel title={t("storage.title")} hint={t("storage.hint")} icon={IconServer}>
						<StoragePanel ownerPubkey={ownerPubkey} privKey={privKey} />
					</Panel>
				</div>
			)}

			{tab === "session" && (
				<div class="stack" style={{ "--gap": "var(--space-l)" }}>
					<Panel title={t("settings.sessionSectionTitle")} icon={IconPower}>
						<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
							{/* Иконку в кнопку НЕ добавлять: она уже стоит в заголовке
							    панели, две одинаковые рядом — перебор. Общее правило
							    для этих экранов: иконку несёт заголовок раздела. */}
							<button type="button" class="btn btn--secondary rigid" onClick={() => lock()}>
								{t("settings.lockNowButton")}
							</button>
							<span class="panel__hint t-hint">{t("settings.sessionHint")}</span>
						</div>
					</Panel>
				</div>
			)}
		</Screen>
	);
}
