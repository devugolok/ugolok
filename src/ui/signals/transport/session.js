// Надзиратель сеанса (transport-decomposition.md, шаг 13; «вышка» и правило rest_for_one):
// КОГДА входить и что делать со связью. ensureConnected — вход с нуля, присоединение к идущему
// или «уже готов»; teardown — полный сброс всего, что создал вход (реестр подписок, таймеры,
// издатель, воркер, пул); resumeTransport — «связь вернулась»; reconnectWithNewSettings — смена relay.
// Правило перезапуска: «вход готов» — только после последнего шага сценария (connect-session,
// фаза ready). Пул ожил, а вход не доведён (phase failed) — вход начинается заново с teardown()
// (повтор loginRetry: по паузе, сразу по «connected» пула или по resume). Сам сценарий —
// login-sequence.js; живые объекты сеанса — session-state.js.
import { getPlatform } from "../../../platform/index.js";
import { logWarn } from "../../../core/diag/boot-log.js";
import { processedEventIds, pendingUndecryptedByGroup, pendingUndecryptedByChannel, channelRetryChains } from "./event-gate.js";
import { stopDiscoveryMaintenance } from "./routes/discovery.js";
import { resetOutgoingPeerListKey } from "./routes/profiles.js";
import { stopContactDecisionsSync } from "../contacts.js";
import { getPublisher, setPublisher, stopOutboxDrainTimer, publish } from "./outbox-bridge.js";
import { resetTransportMachines, requestOutboxDrain } from "./supervisor.js";
import { bindTransportContext } from "./ctx.js";
import { bindQuerySession, clearInboxRelayCache } from "./queries.js";
import { record as traceDelivery } from "../../../core/diag/delivery-trace.js";
import { onLock } from "../auth.js";
import { createLoginRetry } from "../login-retry.js";
import { createResumeTrigger, installResumeSources } from "../transport-resume.js";
import { resetClaimAttempts } from "../event-claim.js";

import { connState, synced, connectSession, subscriptions, live, waitForConnState } from "./session-state.js";
import { connect, stopSweepTimers } from "./login-sequence.js";
import { endpointRegistry, connectWaitMs } from "../../../core/transport/endpoint-candidates.js";

// Диагностика и экраны берут состояние отсюда же (фасад реэкспортирует).
export { connState, synced };

let connectPromise = null;
let connectedForPubkey = null;
// Чем входить повторно, если вход не дошёл до конца (connect-session: phase "failed").
// Ключи и так живут в памяти вкладки до lock(); lock() их отсюда снимает.
let loginCreds = null;
const loginRetry = createLoginRetry({
	run: () => (loginCreds ? ensureConnected(loginCreds.pubkeyHex, loginCreds.privKey, loginCreds.dbKey) : Promise.resolve()),
});
// Сценарий входа сообщает: пул сам дозвонился, а вход не доведён — повторить сейчас; вход готов —
// отменить повторы.
const loginHooks = {
	retryLoginNow: () => loginRetry.now(),
	loginComplete: () => loginRetry.cancel(),
};
bindQuerySession({ connection: () => live.connection, verifyBatch: () => live.verifyBatch });
bindTransportContext({
	connection: () => live.connection,
	verifyBatch: () => live.verifyBatch,
	subs: subscriptions.slots,
	session: connectSession,
	publish: (event) => publish(event),
});

// Диагностика читает состояние пула, но не должна знать про переменную
// connection и её жизненный цикл (она пересоздаётся при смене настроек).
export function getRelayMembers() {
	return live.connection?.getMembers?.() ?? [];
}

// reason: "switch" — снимаем пул, чтобы встал новый (повторный вход, смена relay); "stop" — выход.
function teardown(reason = "switch") {
	connectSession.bump();
	// connState → "disconnected" пишет автомат связи; поздние события снимаемого пула он игнорирует.
	resetTransportMachines(reason);
	setPublisher(null);
	live.verifyBatch = null;
	// Все постоянные подписчики держат closure над СТАРЫМ (закрываемым ниже) пулом: следующий
	// refresh* после нового connect() не должен переиспользовать протухший объект (этап 58 —
	// пять подписчиков когда-то забыли обнулить здесь). Реестр очищает все слоты разом.
	subscriptions.stopAll();
	stopOutboxDrainTimer();
	stopSweepTimers();
	stopDiscoveryMaintenance();
	resetOutgoingPeerListKey();
	stopContactDecisionsSync();
	processedEventIds.clear();
	// Карта попыток — состояние модуля, не соединения. Иначе 8 провалов
	// прошлого входа сжигают то же событие в новом сеансе с первой неудачи.
	resetClaimAttempts();
	pendingUndecryptedByGroup.clear();
	pendingUndecryptedByChannel.clear();
	channelRetryChains.clear();
	clearInboxRelayCache();
	if (live.cryptoWorker) {
		// throw здесь раньше обрывал teardown: onLock глотает ошибку, publisher
		// уже null, а сокет и connectedForPubkey живы. ensureConnected видит
		// «connected» и выходит, не создав издателя. Следующий publish мёртв.
		try {
			live.cryptoWorker.terminate();
		} catch {
			// worker уже остановлен или шим без terminate — сокет всё равно закрываем
		}
		live.cryptoWorker = null;
	}
	if (live.connection) {
		live.connection.close();
		live.connection = null;
	}
	endpointRegistry.stopReprobe();
	connectedForPubkey = null;
	connectPromise = null;
	synced.value = false;
}

// Идемпотентно — singleton-соединение на вкладку. Смена identity (logout/login
// другим аккаунтом в той же вкладке) корректно рвёт старое соединение вместо
// того, чтобы молча продолжать синхронизацию под чужим pubkey-фильтром.
//
// НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ ЖИВЫМ ИСПОЛЬЗОВАНИЕМ (этап 46-довесок): раньше проверялся
// только факт "connectPromise когда-то резолвился" — не РЕАЛЬНОЕ текущее
// состояние соединения. Если WebSocket с тех пор отвалился и снова восстановился
// (autoReconnect relay-pool.js сам чинит его в фоне, с экспоненциальным backoff)
// БЕЗ явного teardown(), возможны два расхождения со старой проверкой: (а)
// connectPromise ещё "жив", но соединение прямо сейчас НЕ "connected" (реконнект
// в процессе) — раньше код уходил на publish()/подписку немедленно и падал с
// "relay-pool: send() недоступен в состоянии 'disconnected'"; (б) connectPromise
// уже сброшен в null где-то ещё, а соединение уже СНОВА "connected" — раньше это
// ошибочно уходило в полный teardown()+connect(), обрывая рабочее соединение
// просто потому, что один флаг не совпал. Проверка ниже основана на РЕАЛЬНОМ
// connection.getState(), а не на связке кэш-флагов.
// «Связь вернулась» (online, возврат из фона, Capacitor resume, bfcache): вход не завершён —
// довести его сейчас; вход готов — разбудить relay (мёртвые переподключаются сразу, живые
// получают пульс) и, если пул на связи, протолкнуть очередь. Без входа (до unlock / после lock) —
// ничего. Вызывается через createResumeTrigger: дребезг гасится там.
export function resumeTransport(reason = "manual") {
	traceDelivery("transport.resume", { reason });
	if (!loginCreds) return "idle";
	// Таблица автомата входа: прерванный вход — довести; идёт или готов — разбудить связь.
	if (connectSession.decide("RESUME", loginCreds.pubkeyHex) === "login") {
		loginRetry.now();
		return "login";
	}
	if (!live.connection) return "idle";
	live.connection.wake?.();
	// Пока пул не на связи, очередь не трогаем: провал засчитался бы попыткой отправки.
	// Переход в "connected" сам запускает drain (onStateChange в connect()).
	if (getPublisher() && live.connection.getState() === "connected") requestOutboxDrain();
	return "wake";
}

let resumeSourcesInstalled = false;
const resumeTrigger = createResumeTrigger({ onResume: (reason) => resumeTransport(reason) });
function ensureResumeSources() {
	if (resumeSourcesInstalled) return;
	resumeSourcesInstalled = true;
	try {
		installResumeSources({ trigger: resumeTrigger, platform: getPlatform() });
	} catch (err) {
		logWarn(`источники «связь вернулась» не подключены: ${err?.message ?? String(err)}`, { key: "bootLog.resumeSourcesFailed", params: { message: err?.message ?? String(err) } });
	}
}

export async function ensureConnected(pubkeyHex, privKey, dbKey) {
	ensureResumeSources();
	const decision = connectSession.begin(pubkeyHex, connectedForPubkey === pubkeyHex && !!live.connection);
	if (decision.action === "join") {
		try {
			await decision.promise;
		} catch {
			// провал не кэшируется — ниже либо присоединимся к уже начатому повтору, либо начнём свой
		}
		if (connectSession.phase() === "ready" && connectedForPubkey === pubkeyHex && live.connection) {
			if (live.connection.getState() === "connected") return;
			await waitForConnState(live.connection, (s) => s === "connected", connectWaitMs(live.connection.getMembers?.().map((m) => m.url) ?? []));
			return;
		}
		const again = connectSession.begin(pubkeyHex, connectedForPubkey === pubkeyHex && !!live.connection);
		if (again.action === "join") return again.promise;
	} else if (decision.action === "ready") {
		// "ready" — вход дошёл до конца (connect-session), пул мог лишь временно отвалиться.
		if (live.connection.getState() === "connected") return;
		await waitForConnState(live.connection, (s) => s === "connected", connectWaitMs(live.connection.getMembers?.().map((m) => m.url) ?? []));
		return;
	}

	// Вход с нуля или повтор незавершённого: пул прошлой попытки мог сам переподключиться,
	// но издателя и подписок из хвоста connect() у него нет — начинаем вход заново.
	teardown();
	connectedForPubkey = pubkeyHex;
	loginCreds = { pubkeyHex, privKey, dbKey };
	const promise = connect(pubkeyHex, privKey, dbKey, loginHooks).catch((e) => {
		if (connectedForPubkey === pubkeyHex) connectPromise = null;
		if (loginCreds?.pubkeyHex === pubkeyHex) loginRetry.schedule();
		throw e;
	});
	connectPromise = connectSession.track(pubkeyHex, promise);
	return connectPromise;
}

// Этап 34 — явное переподключение после смены relay-настроек. Полный разрыв
// (teardown) + сброс кэша ensureConnected, чтобы новый connect() не вернул
// старый connectPromise для того же pubkeyHex — connect() сам прочитает уже
// сохранённый новый relayUrls из локального кэша (этап 58 — весь список, не
// одно активное). Вызывающий UI-код (profile.jsx) обязан вызвать это САМ
// после addRelayUrl/removeRelayUrl/setRelayRole — не скрытый побочный эффект
// внутри доменной функции (CONTRACTS.md, этап 34).
export async function reconnectWithNewSettings(pubkeyHex, privKey, dbKey) {
	teardown();
	connectedForPubkey = null;
	connectPromise = null;
	return ensureConnected(pubkeyHex, privKey, dbKey);
}

onLock(() => {
	loginCreds = null;
	loginRetry.cancel();
	teardown("stop");
});
