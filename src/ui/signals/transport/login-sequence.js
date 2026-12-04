// Сценарий входа (transport-decomposition.md, шаг 13; «предполётный чек-лист»): connect() —
// шаги входа по порядку, их видно в журнале синхронизации (logSync): relay → пул → издатель и
// таймеры → звонки, контакты, «Кто здесь» → история → контакты → права → настройки → отметки
// прочтения → профиль и ключи → устройства и зеркало → конверты → чаты → каналы → файлы →
// досинхронизация. После КАЖДОГО await — проверка поколения сеанса (connectSession.isLive):
// выход или новый вход посреди сценария обрывают старый, и он ничего не дописывает.
// Сеанс (session.js) решает, КОГДА входить; здесь — только КАК. Повтор входа и «вход готов»
// сообщаются через hooks (retryLoginNow, loginComplete) — модуль не импортирует session.js.
import * as Comlink from "comlink";
import CryptoWorker from "../../../workers/crypto.worker.js?worker&inline";
import { BUILD_DEFAULT_RELAYS as DEFAULT_RELAYS, BUILD_BOOTSTRAP_RELAYS } from "../../../config.js";
import { readBootstrapEndpoints, setSelfHostedTurnPairing } from "../../../domain/settings/bootstrap-endpoints.js";
import { getRuntimeConfig } from "../../../domain/settings/runtime-config.js";
import { installCandidateSource } from "../../../domain/settings/endpoint-source.js";
import { endpointRegistry, connectWaitMs } from "../../../core/transport/endpoint-candidates.js";
import { probeRelay } from "../../../core/transport/endpoint-health.js";
import { getPlatform } from "../../../platform/index.js";
import { createRelayPool, fetchFromRelay } from "../../../core/transport/relay-pool.js";
import { logInfo, logWarn } from "../../../core/diag/boot-log.js";
import { record as traceRecord } from "../../../core/diag/call-trace.js";
import { createPublisher } from "../../../core/transport/publisher.js";
import { pickLatest } from "../../../core/sync/lww.js";
import { runBootstrap, getSyncState } from "../../../core/sync/bootstrap.js";
import { shouldSkipColdBootstrap } from "../warm-unlock.js";
import { startIncrementalSync } from "../../../core/sync/incremental-sync.js";
import { rebuildGroups, rebuildEffectivePermissions } from "../../../domain/events/handlers.js";
import { refreshCallSignalSubscription, startCallSignalSubscription } from "./routes/calls.js";
import { refreshSessionPresence, startSessionPresence } from "./routes/presence.js";
import { syncMirroredHistory, refreshLiveMirrorSubscription } from "./routes/mirror.js";
import { refreshFileShareGrantSubscription, refreshFileSubtreeOpSubscription } from "./routes/files.js";
import { startDiscoveryMaintenance } from "./routes/discovery.js";
import { refreshLiveContactListSubscription, refreshOutgoingPeerListSubscription } from "./routes/profiles.js";
import { retryBufferedGroupMessages, sweepBufferedGroupMessages, refreshGroupMessageSubscription } from "./routes/chat.js";
import { refreshChannelGrantSubscription, refreshChannelContentSubscription } from "./routes/channels.js";
import { maintainProblemsChannel } from "./routes/problems-channel.js";
import { startGiftWrapSubscription } from "./routes/giftwrap.js";
import { OUTBOX_DRAIN_INTERVAL_MS, getPublisher, setPublisher, setOwnRelayUrls, startOutboxDrainTimer, publish } from "./outbox-bridge.js";
import { fetchOwnKeyPackageAnnounces } from "./queries.js";
import { oneShotRequest } from "../../../core/transport/deadline.js";
import { getProfile } from "../../../core/crypto/keystore.js";
import { loadDiscoverySettings, buildDiscoveryEvent } from "../../../domain/discovery/discovery.js";
import { ensureOwnKeyPackagePublished, sweepPendingAcks } from "../../../domain/messaging/chat.js";
import { syncDeviceMembership } from "../../../domain/messaging/devices.js";
import { deriveMasterSecret, deriveMirrorKey } from "../../../core/crypto/derivation.js";
import { bumpMessagingActivity } from "../chats.js";
import { contacts, outgoingRequests, configureContactRuntime, reconcileContactsFromEventLog, syncContactDecisionsFromRelay, hydrateProfilesFromCache, setOutgoingPeersListener, refreshGroups, resetProfileRetryState, trimWatchedProfiles, ownDiscoveryVisible } from "../contacts.js";
import { configureCallRuntime } from "../call.js";
import { backfillOwnChannelGrants, listOwnedChannels } from "../../../domain/content/channel.js";
import { rebuildChannelVisibilityGroups } from "../../../domain/content/channel-visibility.js";
import { loadUiSettings, saveUiSettings, hasLocalUiSettings, rebuildUiSettings, applyUiSettingsEvents, KIND_UI_SETTINGS, selfHostedServiceUrls } from "../../../domain/settings/ui-settings.js";
import { buildRelayListEvent, parseRelayListEvent } from "../../../domain/identity/relay-list.js";
import { buildDmRelayListEvent } from "../../../domain/identity/dm-relay-list.js";
import { rebuildReadStatus } from "../../../domain/messaging/read-status.js";
import { rebuildPostDrafts } from "../../../domain/content/post-drafts.js";
import { rebuildPostMarkers } from "../../../domain/content/post-marker.js";
import { rebuildFilesLog } from "../files.js";
import { initMounts } from "../mounts.js";
import { rebuildChannelReadStatus } from "../../../domain/content/channel-read-status.js";
import { KIND_CHAT_TOMBSTONES, KIND_JOURNAL_READ } from "../../../domain/events/kinds.js";
import { rebuildJournalRead, backfillJournalReadCursor, shouldBackfillJournalCursor } from "../../../domain/notifications/journal-read.js";
import { syncChatTombstones } from "../../../domain/messaging/chat-tombstone-sync.js";
import { scrubLegacyMetadata } from "../../../domain/messaging/metadata-scrub.js";
import { ensureProfilePublished, hydrateOwnProfile } from "../../../domain/identity/profile.js";
import { bumpProfileActivity } from "../profile.js";
import { currentUser } from "../auth.js";
import { resetSyncLog, logSync } from "../sync-log.js";
import { t } from "../i18n.js";
import { createResilientVerify } from "../../../core/transport/resilient-verify.js";
import { verify as verifySignature } from "../../../core/crypto/sign.js";

import { synced, connectSession, live, waitForConnState } from "./session-state.js";
import { pairedMemberState, pairedRelayUrl, relayMembers, setPairedRelayUrl } from "../paired-relay.js";
import { attachRelayPool, relayPoolEvent, requestOutboxDrain } from "./supervisor.js";

let lastSessionPubkey = null;
let bufferRetryTimer = null; // Этап 3 (З3.3) — периодический ретрай буфера 445 (нет группы/decrypt fail)
let ackSweepTimer = null; // Этап 5 (З5.5) — периодическая проверка "не пора ли явно подтвердить"
let sessionPresenceStop = null;

// Таймеры сценария входа (буфер 445, подтверждения, присутствие) — сбрасывает teardown() сеанса.
// pairedRelayUrl не чистим: на время реконнекта баннер и так видит пустой состав членов.
export function stopSweepTimers() {
	if (bufferRetryTimer) {
		clearInterval(bufferRetryTimer);
		bufferRetryTimer = null;
	}
	if (ackSweepTimer) {
		clearInterval(ackSweepTimer);
		ackSweepTimer = null;
	}
	if (sessionPresenceStop) {
		sessionPresenceStop();
		sessionPresenceStop = null;
	}
	relayMembers.value = [];
}

// Найдено на реальном использовании: невалидный pubkeyHex (напр. нечётной длины)
// добирался незамеченным до REQ-фильтра bootstrap'а и молча ронял соединение
// на стороне relay ("bad req: error parsing authors: uneven size input to
// from_hex") — с точки зрения пользователя это выглядело как необъяснимый
// обрыв, а не ясная ошибка. Проверяем формат СРАЗУ, на входе.
function assertValidPubkeyHex(pubkeyHex) {
	if (typeof pubkeyHex !== "string" || !/^[0-9a-f]{64}$/i.test(pubkeyHex)) {
		throw new Error(`невалидный pubkey (ожидается 64-hex): "${pubkeyHex}"`);
	}
}

// Этап 61 — bootstrap-обнаружение: первый вход НА ЭТОМ устройстве для
// данного pubkey (нет ни одной локальной записи ui-settings — не отличить
// "новый аккаунт" от "мнемоника на чистом устройстве" иначе) не должен
// слепо подключаться к build-time дефолту, если у pubkey уже есть РЕАЛЬНЫЙ
// опубликованный relay-список (kind:10002) на одном из общеизвестных
// bootstrap-relay. Параллельно (Promise.allSettled) — один недоступный
// bootstrap-relay не должен блокировать остальных (тот же принцип, что
// createRelayPool, этап 58). pickLatest — kind:10002 replaceable, берём
// ОДНУ самую свежую версию, не мёрджим теги нескольких копий.
async function discoverOwnRelaysViaBootstrap(pubkeyHex) {
	// config.json.bootstrapRelays (этап 4A) приоритетнее build-time дефолта —
	// тот же порядок слоёв, что и остальные эндпоинты (docs/config.md).
	const bootstrapRelays = getRuntimeConfig().bootstrapRelays ?? BUILD_BOOTSTRAP_RELAYS;
	if (bootstrapRelays.length === 0) return [];
	const results = await Promise.allSettled(
		bootstrapRelays.map((url) => fetchFromRelay(url, [{ authors: [pubkeyHex], kinds: [10002] }])),
	);
	const events = results.filter((r) => r.status === "fulfilled").flatMap((r) => r.value);
	if (events.length === 0) return [];
	return parseRelayListEvent(pickLatest(events));
}

export async function connect(pubkeyHex, privKey, dbKey, hooks) {
	const epoch = connectSession.token();
	assertValidPubkeyHex(pubkeyHex);
	resetSyncLog();
	// Этап 4A (TZ-cicd-hardening) — config.json дожидается ЗДЕСЬ, до первого
	// обращения к readBootstrapEndpoints() ниже (её build-time дефолт теперь
	// приоритетно берёт значения из config.json, см. bootstrap-endpoints.js).
	// Провал/таймаут loadRuntimeConfig -> {} — откат на build-time дефолт,
	// connect() не блокируется дольше 3с сверху. Э1.3/Р6 — через platform.config
	// (веб: тот же loadRuntimeConfig(); нативные оболочки читают свой config.json
	// из каталога сборки, см. vite.config.js copyNativeConfigJson, Э3/Э4).
	// try/catch — НАЙДЕНО ЖИВЬЁМ (владелец, macOS-сборка Э3, 2026-09-27): пока
	// не все методы адаптера реализованы на каждой платформе, единственный
	// непойманный throw здесь рвал connect() целиком — "Связи нет" без единой
	// попытки подключения к relay. loadRuntimeConfig() сам никогда не бросает
	// (любая его ошибка -> {}), но platform.config.load() — не он один навсегда,
	// это чужая реализация за интерфейсом; откат на build-time дефолт безопаснее
	// падения всего bootstrap'а из-за одного метода адаптера.
	try {
		await getPlatform().config.load();
		if (!connectSession.isLive(epoch)) return;
	} catch (err) {
		logWarn(`platform.config.load() провалился, идём на build-time дефолт: ${err?.message ?? String(err)}`, { key: "bootLog.configLoadFailed", params: { message: err?.message ?? String(err) } });
	}
	// Запасные адреса relay из config.json (если есть): источник ставим до первого же обращения
	// к relay (в том числе разовых fetchFromRelay при поиске relay-списка).
	installCandidateSource();
	// Этап 74 — Часть B, T5.2 (CONTRACTS.md/DESIGN.md "Этап 74", P-2): гидратация
	// profiles.value из персиста ДО любых сетевых запросов — критерий приёмки
	// "холодный старт офлайн показывает закэшированные профили контактов, не
	// инициалы". Не зависит от соединения/контактов — только ownerPubkey/dbKey.
	await hydrateProfilesFromCache(pubkeyHex, dbKey);
	if (!connectSession.isLive(epoch)) return;
	// CHANNEL-V2 часть A2/A4 — переподключение это повод попробовать профили
	// заново, не дожидаясь минуты остывания; чистка "просто увиденных" авторов
	// канала (watched:1) — раз на connect, contactProfiles не растёт без предела.
	resetProfileRetryState();
	await trimWatchedProfiles(pubkeyHex).catch(() => {});
	if (!connectSession.isLive(epoch)) return;
	logSync(t("syncLog.connecting"));
	// Этап 34 — найденное решение (бутстрап-проблема): relay-список нужен ДО того, как
	// можно что-либо получить С relay (включая kind 30072 с синхронизированным списком).
	// Локальный кэш — источник истины для ТЕКУЩЕГО подключения; build-time дефолт —
	// только фолбэк на первый запуск, пока локальной записи ещё нет вовсе.
	// Этап 58 — мультирелейный транспорт: пул реализует ТОТ ЖЕ интерфейс, что одно
	// соединение (DESIGN.md, "ключевое архитектурное решение") — весь код ниже,
	// обращающийся к `connection`, не меняется ни строкой.
	const localSettings = await loadUiSettings(pubkeyHex, dbKey);
	setSelfHostedTurnPairing(localSettings.selfHostedServer);
	if (!connectSession.isLive(epoch)) return;
	let relayEntries = localSettings.relayUrls;
	// Этап 61 — ни разу не подключались с ЭТОГО устройства этим pubkey: прежде
	// чем упасть на build-time дефолт, спросить bootstrap-relay — вдруг у
	// аккаунта уже есть настоящий relay-список (переезд/мнемоника на новом
	// устройстве). Брендово-новый аккаунт тоже пройдёт этот путь (kind:10002
	// ещё не публиковался нигде) — обнаружится пустой список, ничего не сломается,
	// просто один быстрый round-trip (bootstrap-relay по умолчанию — тот же
	// сервер, что и обычный relay, см. CONTRACTS.md, этап 61).
	if (!(await hasLocalUiSettings(pubkeyHex))) {
		logSync(t("syncLog.searchingRelay"));
		const discovered = await discoverOwnRelaysViaBootstrap(pubkeyHex).catch(() => []);
		if (!connectSession.isLive(epoch)) return;
		if (discovered.length > 0) {
			relayEntries = discovered;
			logSync(t("syncLog.relayFound", { count: discovered.length }));
			// Сохранить локально СРАЗУ — иначе следующий вход снова делал бы
			// bootstrap-запрос. publisher на этот момент ещё не создан — publish
			// заведомо падает, best-effort (тот же принцип, что и everywhere в
			// этом файле: локальное сохранение не зависит от результата публикации).
			await saveUiSettings(pubkeyHex, privKey, dbKey, { ...localSettings, relayUrls: discovered }, async () => {
				throw new Error("publisher ещё не создан на этот момент connect()");
			});
		} else {
			logSync(t("syncLog.relayNotFoundDefault"));
		}
	}
	if (relayEntries.length === 0) {
		const boot = readBootstrapEndpoints();
		relayEntries = [{ url: boot.relayUrl || DEFAULT_RELAYS[0] || "ws://127.0.0.1:7777", read: true, write: true }];
	}
	setOwnRelayUrls(relayEntries.map((e) => e.url));
	setPairedRelayUrl(selfHostedServiceUrls(localSettings.selfHostedServer, null).relay);
	if (!connectSession.isLive(epoch)) return;
	let pool = null;
	let instanceSubsReady = false;
	pool = createRelayPool(relayEntries, {
		privKey,
		// TZ-diag-trace.md §2.5 — общий сокет аккаунта (звонок 1:1 сигналит
		// через него же, см. configureCallRuntime ниже); record() сам решает,
		// писать ли что-то, по флагу — здесь можно передавать его всегда.
		onTrace: traceRecord,
		// Решения по состоянию пула (connState, отклонение висящих publish, очередь, повтор входа) —
		// у надзирателя автоматов (supervisor.js). Событие пула, который уже не текущий (смена relay,
		// выход, повторный вход), автомат связи игнорирует — см. machines/relay-link.js.
		onStateChange: (s) => {
			if (pool) relayPoolEvent(pool, s);
		},
		onMembers: () => {
			if (pool) relayMembers.value = pool.getMembers();
			if (instanceSubsReady) {
				refreshCallSignalSubscription();
				refreshSessionPresence();
			}
		},
	});
	relayMembers.value = pool.getMembers();
	if (!connectSession.isLive(epoch)) {
		pool.close();
		return;
	}
	live.connection = pool;
	attachRelayPool(pool, { pubkeyHex, dbKey, retryLoginNow: hooks.retryLoginNow });
	live.connection.connect();
	// Фоновая перепроверка основного адреса (раз в 5 мин, пока соединение сидит на запасном).
	endpointRegistry.ensureReprobe((u) => probeRelay(u, { timeoutMs: 4000 }));
	await waitForConnState(live.connection, (s) => s === "connected", connectWaitMs(relayEntries.map((e) => e.url)));
	if (!connectSession.isLive(epoch)) return;
	logSync(t("syncLog.connectingDone"));

	// Старый WebView может не создать воркер вовсе (CSP/нет blob-воркеров): тогда без
	// него — подписи проверяются в главном потоке (createResilientVerify(null, …)).
	let cryptoWorker = null;
	let api = null;
	try {
		cryptoWorker = new CryptoWorker();
		api = Comlink.wrap(cryptoWorker);
	} catch (err) {
		cryptoWorker = null;
		console.warn("crypto-воркер не создан, проверка подписей в главном потоке", err?.message ?? err);
	}
	live.cryptoWorker = cryptoWorker;
	// Зависший воркер больше не останавливает подписки: срок 10 с и проверка в главном потоке.
	const verifyBatch = createResilientVerify(api ? (events) => api.batchVerify(events) : null, verifySignature, {
		onFallback: (why, n) => console.warn(`verifyBatch: воркер не ответил (${why}), ${n} событий проверены в главном потоке`),
	});
	live.verifyBatch = verifyBatch;

	const publisher = createPublisher(live.connection, {
		// 8 с без OK — сокет, скорее всего, зомби (NAY-77). Закрываем write-члены,
		// чтобы следующий SEND_OFFER пошёл в новое соединение, а не в то же.
		// dropWriteSockets ничего не возвращает: ?? позвал бы dropSocket следом.
		onTimeout: () => {
			const conn = live.connection;
			if (typeof conn.dropWriteSockets === "function") conn.dropWriteSockets("publish-timeout");
			else conn.dropSocket?.("publish-timeout");
		},
	});
	setPublisher(publisher);
	live.connection.addMessageHandler(publisher.handleMessage);
	requestOutboxDrain();
	startOutboxDrainTimer(requestOutboxDrain);
	if (bufferRetryTimer) clearInterval(bufferRetryTimer);
	bufferRetryTimer = setInterval(() => sweepBufferedGroupMessages(pubkeyHex, privKey, dbKey, publish), OUTBOX_DRAIN_INTERVAL_MS);
	if (typeof bufferRetryTimer?.unref === "function") bufferRetryTimer.unref();
	if (ackSweepTimer) clearInterval(ackSweepTimer);
	// Этап 5 (З5.5) — та же периодичность, что остальные sweep-таймеры: сама
	// sweepPendingAcks — no-op на большинстве тиков (порог простоя 5 минут
	// проверяется внутри неё), частый вызов дёшев, не требует своего интервала.
	ackSweepTimer = setInterval(() => sweepPendingAcks(pubkeyHex, privKey, dbKey, publish), OUTBOX_DRAIN_INTERVAL_MS);
	if (typeof ackSweepTimer?.unref === "function") ackSweepTimer.unref();

	// Этап 48 — голосовая связь: один call-runtime на подключение (тот же принцип,
	// что configureDefaultBackend в app.jsx, этап 47) — publisher.publish уже готов.
	configureCallRuntime({
		myPubkey: pubkeyHex,
		privKey,
		publish,
		dbKey,
		// Агрегат пула остаётся «connected», пока жив официальный релей.
		// Звонок при сопряжении ждёт член острова, иначе 25 с пишем в пустоту.
		getRelayState: () => (pairedRelayUrl.value ? pairedMemberState() : live.connection.getState()),
	});
	// Гудок звонящего — RING_TIMEOUT (60 с) и не ждёт, пока подтянется история. Подписка на
	// kind 20075 сразу после реле, иначе холодный ответ с пальца опаздывает.
	startCallSignalSubscription(pubkeyHex, verifyBatch);
	// Этап 49 — контакты: один contact-runtime на подключение, тот же принцип.
	// load() внутри себя мигрирует legacy-таблицы (contacts/blockedContacts/
	// contactRequests, отложено до unlock — dbKey недоступен в Dexie upgrade).
	setOutgoingPeersListener((peers) => {
		refreshOutgoingPeerListSubscription(pubkeyHex, peers);
	});
	await configureContactRuntime({ ownerPubkey: pubkeyHex, privKey, dbKey, publish });
	if (!connectSession.isLive(epoch)) return;
	if (sessionPresenceStop) sessionPresenceStop();
	sessionPresenceStop = startSessionPresence({
		pubkeyHex,
		privKey,
		publish,
		verifyBatch,
		getAuthors: () => contacts.value,
	});
	instanceSubsReady = true;
	refreshCallSignalSubscription();
	refreshSessionPresence();
	// Счётчик «Кто здесь» читает панель на любом экране. Снимок и подписка
	// сессионные, не экранные. Ошибка снимка не обрывает connect(): иначе
	// ensureConnected на уже живом пуле выйдет и не дойдёт до gift wrap.
	await startDiscoveryMaintenance(pubkeyHex);
	if (!connectSession.isLive(epoch)) return;

	const lastSeen = await getSyncState(live.connection.getUrl());
	if (!connectSession.isLive(epoch)) return;
	const skipCold = shouldSkipColdBootstrap(lastSessionPubkey, pubkeyHex, lastSeen);

	logSync(t("syncLog.loadingHistory"));
	if (!skipCold) {
		const bootstrapResult = await runBootstrap(live.connection, pubkeyHex, { verifyBatch });
		if (!connectSession.isLive(epoch)) return;
		logSync(t("syncLog.loadingHistoryDone", { count: bootstrapResult.addedCount }));
	} else {
		logSync(t("syncLog.loadingHistoryDone", { count: 0 }));
	}
	logSync(t("syncLog.contacts"));
	await reconcileContactsFromEventLog(pubkeyHex);
	if (!connectSession.isLive(epoch)) return;
	// Документ решений (kind 30078) и свежий kind 10000 — прямым запросом до
	// EOSE, даже при тёплом входе без bootstrap. До этого входящие заявки и их
	// уведомления держатся в contact-runtime: давно отклонённая заявка иначе
	// всплывала бы на новой установке. Таймаут — повтор в фоне, вход не ждёт.
	await syncContactDecisionsFromRelay(live.connection, pubkeyHex, { verifyBatch });
	if (!connectSession.isLive(epoch)) return;
	// Этап 74 — найдено живой проверкой: живая подписка на СВОИ kind:3/10000 —
	// без неё принятая заявка/блокировка не долетала до сиблинг-устройств до
	// следующего connect(). Безусловно (как refreshChannelGrantSubscription
	// ниже) — состояние владельца, не экрано-триггерное.
	await refreshLiveContactListSubscription(pubkeyHex);
	if (!connectSession.isLive(epoch)) return;
	refreshOutgoingPeerListSubscription(pubkeyHex, outgoingRequests.value.map((state) => state.peerPubkey));
	logSync(t("syncLog.contactsDone"));
	logSync(t("syncLog.permissions"));
	await rebuildGroups(pubkeyHex, privKey, dbKey);
	if (!connectSession.isLive(epoch)) return;
	await rebuildEffectivePermissions(pubkeyHex, privKey);
	if (!connectSession.isLive(epoch)) return;
	logSync(t("syncLog.permissionsDone"));
	logSync(t("syncLog.settings"));
	await rebuildUiSettings(pubkeyHex, privKey, dbKey);
	if (!connectSession.isLive(epoch)) return;
	logSync(t("syncLog.settingsDone"));
	// Этап 59 — backfill: делает kind:10002 реальным для аккаунтов, заведённых
	// до этапа 59 (relayUrls до сих пор нигде публично не анонсировался, кроме
	// куцего self-check'а diagnostics.jsx).
	//
	// Этап 71-довесок (найдено живой проверкой, восстановление по мнемонике на
	// чистом устройстве, ТЗ-NATIVE-APPS §6.3) — комментарий ВЫШЕ был неверен:
	// "republish на каждый вход безопасен и идемпотентен по протокольной
	// природе" верно ТОЛЬКО когда republish несёт ТЕ ЖЕ данные. `rebuildUiSettings`
	// читает СВОЙ локальный кэш `events` (наполняется общим bootstrap выше) — если
	// bootstrap не успел (таймаут runBootstrap, коммит 9ec2a3d, медленная сеть,
	// заблокированный relay), локальный kind:30072 пуст, `loadUiSettings`
	// возвращает build-default relayUrls — и этот backfill СТИРАЕТ настоящий
	// список пользователя на relay (kind:10002/10050 replaceable) build-дефолтом.
	// Тот же класс бага, что identity/profile.js's ensureProfilePublished
	// (kind:0) — то же лекарство: публикуем, ТОЛЬКО когда точно знаем состояние
	// на relay, не полагаясь на то, успел ли bootstrap его донести до локального
	// кэша. "Не знаю" означает "не трогаю", не "считаю, что там пусто".
	if (!skipCold) {
		let settingsConfirmed = true;
		try {
			const remoteSettingsEvents = await oneShotRequest(live.connection, [{ authors: [pubkeyHex], kinds: [KIND_UI_SETTINGS] }], {
				timeoutMs: 10000,
				verifyBatch,
			});
			if (remoteSettingsEvents.length > 0) {
				// На relay уже ЕСТЬ настройки — подтягиваем САМУЮ свежую версию
				// напрямую (не дожидаясь, донесёт ли её общий bootstrap до локального
				// кэша), чтобы backfill ниже публиковал ПРАВИЛЬНЫЙ список, не пустой/дефолтный.
				await applyUiSettingsEvents(pubkeyHex, privKey, dbKey, remoteSettingsEvents);
			}
		} catch {
			// Таймаут/relay недоступен/ответ неполный — состояние на relay НЕИЗВЕСТНО,
			// backfill в этом connect() пропускаем целиком (не публикуем ничего),
			// повторим на следующем connect() — та же терпимость к частичному сбою,
			// что withDeadline/outbox.drain() в остальном проекте.
			settingsConfirmed = false;
		}
		if (settingsConfirmed) {
			const settingsAfterRebuild = await loadUiSettings(pubkeyHex, dbKey);
			setSelfHostedTurnPairing(settingsAfterRebuild.selfHostedServer);
			getPublisher().publish(buildRelayListEvent(privKey, settingsAfterRebuild.relayUrls)).catch(() => {});
			// Этап 60 — тот же backfill-принцип, для kind:10050 (NIP-17, "куда мне
			// присылайте") — только read-relay, см. ui-settings.js's publishRelayList.
			getPublisher()
				.publish(buildDmRelayListEvent(privKey, settingsAfterRebuild.relayUrls.filter((r) => r.read).map((r) => r.url)))
				.catch(() => {});
		}
	}
	// DISCOVERY (CONTRACTS.md §DISCOVERY, T2+T4) — тот же backfill-принцип, что
	// kind:10002/10050 выше: без этого события 30073 переставало доходить до
	// реле насовсем после первого же connect() без соединения в момент
	// публикации (VisibilitySection не проверяла ensureConnected). Republish
	// на каждый connect() безопасен — событие replaceable и дешёвое. T4 —
	// добавлена проверка срока (visibleUntil): переиздавать протухшую
	// трансляцию бессмысленно и невозможно (buildDiscoveryEvent бросит на
	// visibleUntil в прошлом при visible:true). bio читается тем же способом,
	// что publishDiscoverySettings (getProfile), не кэшируется отдельно.
	const discoverySettings = await loadDiscoverySettings(pubkeyHex);
	if (!connectSession.isLive(epoch)) return;
	ownDiscoveryVisible.value = discoverySettings.visible && discoverySettings.visibleUntil > Math.floor(Date.now() / 1000);
	if (!skipCold && discoverySettings.visible && discoverySettings.visibleUntil > Math.floor(Date.now() / 1000)) {
		const discoveryChannels = discoverySettings.showChannels
			? (await listOwnedChannels(pubkeyHex, dbKey)).filter((c) => discoverySettings.channelIds.includes(c.id)).map((c) => ({ id: c.id, name: c.name, description: c.description }))
			: [];
		let discoveryBio = "";
		try {
			discoveryBio = (await getProfile(pubkeyHex)).bio;
		} catch {
			// не должно происходить для залогиненного пользователя — best-effort
		}
		getPublisher()
			.publish(buildDiscoveryEvent(privKey, { visible: true, showChannels: discoverySettings.showChannels, channels: discoveryChannels, visibleUntil: discoverySettings.visibleUntil, bio: discoveryBio }))
			.catch(() => {});
	}
	logSync(t("syncLog.readMarks"));
	// AC-06 (TECH.md §15) — read-status обязан синхронизироваться между устройствами;
	// до этого вызова foldReadStatus срабатывала ТОЛЬКО на устройстве, опубликовавшем
	// kind 30070, второе устройство той же identity никогда не читало его обратно.
	await rebuildReadStatus(pubkeyHex, privKey, dbKey);
	await rebuildPostDrafts(pubkeyHex, privKey, dbKey);
	await rebuildPostMarkers(pubkeyHex, privKey, dbKey);
	if (!connectSession.isLive(epoch)) return;
	// Этап 47 — тот же класс кросс-device синхронизации, что AC-06 выше, но для
	// read-tracking каналов (kind 30074), не личных чатов.
	await rebuildChannelReadStatus(pubkeyHex, privKey);
	if (!connectSession.isLive(epoch)) return;
	// Журнал: курсор «прочитано до» до разбора конвертов, иначе повтор истории
	// успевает записать всё непрочитанным. Запрос не удался — не публикуем
	// пустой курсор поверх того, что на реле уже может быть.
	let journalRemote = [];
	let journalRemoteKnown = false;
	try {
		journalRemote = await oneShotRequest(live.connection, [{ authors: [pubkeyHex], kinds: [KIND_JOURNAL_READ] }], {
			timeoutMs: 10000,
			verifyBatch,
		});
		journalRemoteKnown = true;
	} catch {
		journalRemoteKnown = false;
	}
	if (!connectSession.isLive(epoch)) return;
	await rebuildJournalRead(pubkeyHex, privKey, dbKey, journalRemoteKnown ? journalRemote : undefined);
	if (shouldBackfillJournalCursor(journalRemoteKnown, journalRemote.length)) {
		await backfillJournalReadCursor(pubkeyHex, privKey, dbKey, publish);
	}
	if (!connectSession.isLive(epoch)) return;
	logSync(t("syncLog.readMarksDone"));
	// AUDIT-EGOROD J1: одноразовая зачистка старых событий с открытыми d-тегами
	// (pubkey собеседника / id канала). Не блокирует вход, не бросает; флаг в
	// keystore ставится только после успешной публикации всего набора.
	scrubLegacyMetadata(pubkeyHex, privKey, dbKey, publish).catch(() => {});

	// Этап 71 (пользователь, живьём — несколько окон/браузеров одной identity):
	// hydrateOwnProfile обязана отработать ДО ensureProfilePublished ниже — иначе
	// первый вход на новом устройстве публикует ГОЛЫЙ {name} (keystore ещё
	// пустой), стирая на relay уже существующие about/picture (kind:0
	// replaceable, PROCESS-DOCS/CONTRACTS.md, "Этап 71"). Заодно закрывает
	// исходную находку (вход с чистого устройства по мнемонике): bootstrap выше
	// уже стянул kind 0 в db.events через authors:[я], но раньше ничто не
	// читало его в keystore до этой точки — avatar/bio оставались пустыми
	// НАВСЕГДА, не временно.
	logSync(t("syncLog.profile"));
	await hydrateOwnProfile(pubkeyHex);
	if (!connectSession.isLive(epoch)) return;
	logSync(t("syncLog.profileDone"));

	logSync(t("syncLog.publishingKeyProfile"));
	await ensureOwnKeyPackagePublished(pubkeyHex, privKey, dbKey, publish);
	if (!connectSession.isLive(epoch)) return;
	// Этап 37 — свежезарегистрированный пользователь иначе не разослал бы имя
	// вовсе, пока сам не тронет вкладку "Био". Идемпотентно (локальный флаг),
	// best-effort (сбой сети не блокирует остальной connect()).
	if (currentUser.value?.login) {
		await ensureProfilePublished(pubkeyHex, currentUser.value.login, privKey, publish, live.connection, verifyBatch);
		if (!connectSession.isLive(epoch)) return;
	}
	logSync(t("syncLog.publishingKeyProfileDone"));

	// Надгробия удалённых чатов — до зеркала и конвертов. Иначе чистая установка
	// успевает накатить старую переписку, пока пометки ещё нет.
	let tombRemote = [];
	let tombRemoteKnown = false;
	try {
		tombRemote = await oneShotRequest(live.connection, [{ authors: [pubkeyHex], kinds: [KIND_CHAT_TOMBSTONES] }], {
			timeoutMs: 10000,
			verifyBatch,
		});
		tombRemoteKnown = true;
	} catch {
		tombRemoteKnown = false;
	}
	if (!connectSession.isLive(epoch)) return;
	const tombSync = await syncChatTombstones(pubkeyHex, privKey, dbKey, publish, tombRemoteKnown ? tombRemote : undefined);
	if (tombSync.purged > 0) bumpMessagingActivity();
	if (!connectSession.isLive(epoch)) return;

	logSync(t("syncLog.devices"));
	const mirrorKey = deriveMirrorKey(deriveMasterSecret(privKey));
	if (!skipCold) {
		// DESIGN.md, этап 25, раздел 1 — распознать sibling-устройства этой identity
		// (уже опубликованные kind 443 с тегом device, включая исторические — тот же
		// authors:[я] поток, что и остальной bootstrap) и добавить в активные MLS-группы.
		await syncDeviceMembership(pubkeyHex, privKey, dbKey, publish, () => fetchOwnKeyPackageAnnounces(pubkeyHex), { isLive: () => connectSession.isLive(epoch) });
		if (!connectSession.isLive(epoch)) return;
		logSync(t("syncLog.devicesDone"));
		logSync(t("syncLog.chatHistory"));
	} else {
		logSync(t("syncLog.devicesDone"));
		logSync(t("syncLog.chatHistory"));
	}
	// NAY-87. Тёплый вход тоже дочитывает зеркало. Если хвост уже исчерпан, это одно
	// чтение курсора, без REQ. Обрыв первой страницы по-прежнему останавливает вход.
	await syncMirroredHistory(pubkeyHex, mirrorKey, dbKey);
	if (!connectSession.isLive(epoch)) return;
	// Этап 72 — постоянная подписка СРАЗУ после одноразового catch-up выше:
	// дальнейшие зеркалированные события (от других устройств этой identity,
	// живьём) больше не ждут следующего connect()/reload.
	await refreshLiveMirrorSubscription(pubkeyHex, mirrorKey, dbKey);
	if (!connectSession.isLive(epoch)) return;
	logSync(t("syncLog.chatHistoryDone"));

	// bumpMessagingActivity()/bumpProfileActivity() — chat.jsx/app.jsx-бейджи
	// перечитывают контакты/непрочитанное ТОЛЬКО по этим сигналам, а до сих пор
	// их бампали только ЖИВЫЕ входящие события (см. ниже) — если экран уже
	// смонтирован (чат/бейдж в сайдбаре видны сразу после логина), его эффект
	// отработал ОДИН раз на ещё пустом состоянии и не перезапускался, даже
	// когда bootstrap/синхронизация выше всё заполнили. В конце (не сразу после
	// hydrateOwnProfile) — отражает полностью досинхронизированное состояние.
	bumpProfileActivity();
	bumpMessagingActivity();

	// Входящие конверты (gift wrap) — отдел routes/giftwrap.js: таблица «kind rumor → обработчик».
	startGiftWrapSubscription(pubkeyHex, privKey, dbKey, verifyBatch, { publish, refreshGroupMessageSubscription, retryBufferedGroupMessages });

	// Подписка на входящие kind 445 (Group Message) — по #h, не по authors (эфемерный
	// отправитель на каждое сообщение, NIP-EE). Восстанавливает уже установленные чаты
	// после reload; refreshGroupMessageSubscription (вызывается и выше, при Welcome)
	// обновляет фильтр, когда появляется новый чат.
	await refreshGroupMessageSubscription(pubkeyHex, privKey, dbKey, publish);
	if (!connectSession.isLive(epoch)) return;

	logSync(t("syncLog.channels"));
	// Этап 30 — восстановление подписок на VIEW-гранты/контент каналов после
	// reload/переподключения, тот же принцип, что refreshGroupMessageSubscription выше.
	await refreshChannelGrantSubscription(pubkeyHex, privKey, dbKey);
	if (!connectSession.isLive(epoch)) return;
	await refreshChannelContentSubscription(pubkeyHex, dbKey);
	if (!connectSession.isLive(epoch)) return;
	// Этап 55 — довыдача self-гранта владельческим каналам, созданным ДО фикса
	// (включая уже существующие реальные каналы) — без этого второе устройство
	// той же личности никогда не расшифрует собственный канал.
	const backfilledChannelCount = await backfillOwnChannelGrants(pubkeyHex, privKey, dbKey, publish);
	if (!connectSession.isLive(epoch)) return;
	if (backfilledChannelCount > 0) {
		logSync(t("syncLog.channelsBackfilled", { count: backfilledChannelCount }));
	} else {
		logSync(t("syncLog.channelsNoChanges"));
	}
	// NAY-109 — канал острова. Не ждём окончания рассылки: вход не должен
	// стоять, пока реле отдаёт профили. Обрыв сеанса обрывает и эту работу.
	maintainProblemsChannel(pubkeyHex, privKey, dbKey, epoch, publish).catch((err) => {
		console.warn("problems channel: не удалось подготовить канал", err?.message ?? err);
	});

	logSync(t("syncLog.files"));
	// Этап 53 И6, задача 6.7 — доли: восстанавливает activeMounts ИЗ ХРАНИЛИЩА
	// (не из UI-состояния экрана "Файлы" — тот мог не открываться в этой
	// сессии вовсе) ДО подписки на #h, иначе fileSubtreeOpSubscription не
	// узнает rootId уже смонтированных долей.
	await initMounts(pubkeyHex, dbKey);
	if (!connectSession.isLive(epoch)) return;
	await refreshFileShareGrantSubscription(pubkeyHex, privKey, dbKey);
	if (!connectSession.isLive(epoch)) return;
	await refreshFileSubtreeOpSubscription(pubkeyHex, dbKey);
	if (!connectSession.isLive(epoch)) return;
	logSync(t("syncLog.filesDone"));

	await startIncrementalSync(live.connection, pubkeyHex, {
		verifyBatch,
		onCaughtUp: () => {
			synced.value = true;
			logInfo("синхронизация завершена", { key: "bootLog.syncDone" });
			logSync(t("syncLog.complete"));
			// Инкрементальная синхронизация — отдельный, более поздний рубеж, чем
			// основной bootstrap выше (может донести то, что пришло уже во время
			// него) — тот же бамп, та же причина: экраны/бейджи, смонтированные
			// ДО этого момента, сами не перечитаются.
			bumpMessagingActivity();
			bumpProfileActivity();
		},
		onEvent: async (addedCount) => {
			if (addedCount > 0) {
				await reconcileContactsFromEventLog(pubkeyHex);
				await rebuildGroups(pubkeyHex, privKey, dbKey);
				// Этап 74 — найдено живой проверкой (не домысел): rebuildGroups
				// пишет ТОЛЬКО в Dexie (groups/groupMembers) — Preact-сигнал `groups`
				// (ui/signals/contacts.js) обновлялся ТОЛЬКО когда UI-экран
				// (channels.jsx/contacts.jsx) монтировался сам и звал refreshGroups()
				// на своём useEffect. Если экран уже был открыт на сиблинг-устройстве
				// в момент прихода живого kind:30050 (создание/переименование группы,
				// добавление/удаление участника) — сигнал никогда не обновлялся сам,
				// в отличие от contacts/profiles (уже реактивны через EMIT/сигналы).
				// Тот же класс бага, что был у contact-list (см. запись этого же
				// этапа выше) — сама доставка/фолд работали, отсутствовал ТОЛЬКО
				// мост "Dexie обновлена -> Preact-сигнал перечитан".
				await refreshGroups(pubkeyHex, dbKey);
				// Этап 74 — найдено живой проверкой: channelVisibilityGroups (какие
				// группы дают видимость каналу) раньше не синхронизировалась к sibling-
				// устройствам владельца вовсе (channel-visibility.js's addVisibilityGroup/
				// removeVisibilityGroup/createChannel теперь публикуют
				// CHANNEL_VISIBILITY_SYNC_KIND) — здесь та же точка приёма, что группы.
				await rebuildChannelVisibilityGroups(pubkeyHex, privKey, dbKey);
				await rebuildEffectivePermissions(pubkeyHex, privKey);
				// Этап 53 И5 (задача 5.3) — живой фолд журнала операций дерева
				// файлов. Безопасный no-op, если экран "Файлы" ни разу не
				// открывался в этой сессии (CONTRACTS.md — ленивая активация,
				// осознанное отличие от трёх вызовов выше).
				await rebuildFilesLog(pubkeyHex, privKey);
				await rebuildPostDrafts(pubkeyHex, privKey, dbKey);
				await rebuildPostMarkers(pubkeyHex, privKey, dbKey);
			}
		},
	});
	if (!connectSession.isLive(epoch)) return;
	lastSessionPubkey = pubkeyHex;
	connectSession.markReady(epoch);
	hooks.loginComplete();
}
