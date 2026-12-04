import { createMachine } from "../fsm/fsm.js";
import { createPublisher } from "./publisher.js";
import { createAuthHandler } from "./relay-auth.js";
import { noteRelayFrame, normalizeRelayUrl } from "./relay-activity.js";
import { getEndpointSelector, DEFAULT_CONNECT_TIMEOUT_MS, FIRST_FRAME_PROBE_MS, QUICK_NEXT_CANDIDATE_MS } from "./endpoint-candidates.js";
import { RELAY_CONNECTION_MACHINE, EXTERNAL_STATE, OPEN_PHASES } from "./relay-connection-machine.js";

// strfry принимает событие до +900 с (rejectEventsNewerThanSeconds).
// Курсор since режем по локальным часам, не по этому потолку: одно
// событие с быстрыми часами иначе двигает фильтр вперёд, и честные
// события с меньшим created_at реле уже не отдаёт. Повтор по id
// отсекается, поэтому обрезка до сейчас только перечитывает хвост.

// strfry maxWebsocketPayloadSize. Кадр длиннее этого на сокет не кладётся,
// а JSON.parse без потолка разворачивает его в память целиком.
export const MAX_RELAY_FRAME_CHARS = 131072;

// На одну подписку. Старый id вытесняется и может прийти снова:
// обработчики идемпотентны, а множество не должно расти всю сессию.
export const SEEN_EVENT_LIMIT = 4096;

function rememberSeen(seen, eventId) {
  if (seen.size >= SEEN_EVENT_LIMIT) seen.delete(seen.values().next().value);
  seen.add(eventId);
}

function clampRelayCreatedAt(createdAt) {
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  return Math.min(createdAt, Math.floor(Date.now() / 1000));
}

function advanceWatermark(map, subId, createdAt) {
  const capped = clampRelayCreatedAt(createdAt);
  if (capped === null) return;
  const prev = map.get(subId);
  if (prev === undefined || capped > prev) map.set(subId, capped);
}

// TZ-recovery-policy.md §5 — множитель 1.7 (был 2) и разброс ±30% (был 0.2):
// найдено в 10-LIVE-INCIDENT-2026-09-07.md §11.5 живьём — 11 циклов
// "подключение-отключение" за 14с, потому что onopen (даже для соединения,
// прожившего доли секунды) сбрасывал reconnectAttempt в 0 и следующая
// попытка снова стартовала с baseMs — экспонента фактически не росла ни
// разу. RECONNECT_STABLE_MS (§5) — сброс происходит ТОЛЬКО после того, как
// соединение продержалось успешным дольше этого времени.
const DEFAULT_BACKOFF = { baseMs: 1000, maxMs: 30000, multiplier: 1.7, jitter: 0.3 };
const RECONNECT_STABLE_MS = 5000;

export function computeBackoffDelay(attempt, config = DEFAULT_BACKOFF) {
  const raw = Math.min(config.baseMs * config.multiplier ** attempt, config.maxMs);
  if (!config.jitter) return raw;
  const spread = raw * config.jitter;
  return raw - spread + Math.random() * spread * 2;
}

// Найдено живой проверкой (владелец, реальный телефон, 2026-09-29) —
// приём заявки в контакты долетел только после ручного logout/login.
// Причина: reconnect в этом файле раньше полагался ИСКЛЮЧИТЕЛЬНО на
// нативные onclose/onerror браузерного WebSocket. На мобильной сети
// (переключение вышки, Wi-Fi↔LTE handoff, NAT-таймаут оператора) TCP-
// соединение может "тихо" зависнуть без единого события — readyState
// остаётся OPEN, ни onclose, ни onerror не срабатывают, а relay уже
// давно не видит эту сессию. Application-level heartbeat — REQ с
// {limit:0} (relay обязан сразу ответить EOSE, NIP-01, без единого
// EVENT) — единственный способ ЗАМЕТИТЬ это со стороны клиента:
// JS WebSocket API не даёт доступа к protocol-level ping/pong.
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10000;

export function createRelayConnection(url, options = {}) {
  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
  const backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
  const autoReconnect = options.autoReconnect ?? true;
  const onMessage = options.onMessage;
  const onStateChange = options.onStateChange;
  // 0/null — выключить (эфемерные one-shot соединения publishToRelay/
  // fetchFromRelay ниже сами закрываются раньше, чем heartbeat успел бы
  // сработать, но явно не заводить лишний таймер и обработчик проще).
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  // TZ-diag-trace.md §2.5/§0.3 — необязательный, DI (не импорт трассировщика
  // сюда: relay-pool.js обслуживает и звонки, и весь остальной трафик
  // аккаунта, и не должен ничего знать про диагностический экран). Не меняет
  // ни backoff, ни порядок операций ниже — только добавляет запись рядом.
  const onTrace = options.onTrace;
  function trace(ev, payload) {
    if (!onTrace) return;
    try {
      onTrace(ev, { url, ...payload });
    } catch {
      // сбой трассировки не должен ронять транспорт
    }
  }

  // Состояние сокета — автомат RELAY_CONNECTION_MACHINE (relay-connection-machine.js);
  // побочные эффекты переходов (сокет, пауза) — в afterTransition ниже.
  let machine = null;
  let ws = null;
  // Последнее закрытие сокета (код и причина) — для журнала состояний на экране диагностики:
  // «сокет закрыт (1006)» объясняет переход «на связи → переподключаемся».
  let lastClose = null;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let stableTimer = null; // TZ-recovery-policy.md §5 — см. RECONNECT_STABLE_MS выше
  // NIP-42/strfry: REQ с gift-wrap (kind 1059 и др. restricted) до AUTH
  // закрывается CLOSED auth-required. Повторяем активные REQ после AUTH_OK.
  const activeReqs = new Map();
  // Курсор since по подписке. Двигается только noteVerified — после проверки
  // подписи, не из сырого кадра. Метка обрезается до сейчас+900с.
  const lastEventCreatedAtBySubId = new Map();
  // Водяной знак обработки (reportProcessed). withResumedSince предпочитает
  // его, если для subId он есть: kind 445 может пройти подпись и всё равно
  // остаться в буфере. Сырой кадр сюда не пишет.
  const processedWatermarkBySubId = new Map();
  // События, которые подпись прошли, но обработка не сохранила. since не
  // должен стать больше их created_at, иначе реконнект их не запросит.
  const cursorHoldsBySubId = new Map();
  let heartbeatTimer = null;
  let heartbeatWatchdogTimer = null;
  let heartbeatHandler = null;

  // Запасные адреса (endpoint-candidates.js). url выше — ИМЯ relay: оно идёт в AUTH, курсоры
  // и интерфейс. Сокет открывается на attemptUrl; без списка кандидатов он равен url и ничего
  // из блока ниже не срабатывает (селектор null).
  let selector = null;
  const candidateCycle = new Set(); // адреса, уже пробованные в текущем круге этим соединением
  let attemptUrl = url;
  let attemptStartedAt = 0;
  let attemptGotFrame = false;
  let attemptReported = false;
  let lastAttemptFailed = false;
  let connectTimer = null;
  let firstFrameTimer = null;
  let firstFrameDeadlineTimer = null;
  let probeSubId = null;

  function unrefTimer(t) {
    if (typeof t?.unref === "function") t.unref();
    return t;
  }

  function clearAttemptTimers() {
    for (const t of [connectTimer, firstFrameTimer, firstFrameDeadlineTimer]) if (t) clearTimeout(t);
    connectTimer = firstFrameTimer = firstFrameDeadlineTimer = null;
  }

  function failAttempt(reason) {
    if (!selector || attemptReported || attemptGotFrame) return;
    attemptReported = true;
    lastAttemptFailed = true;
    trace("candidate-fail", { via: attemptUrl, reason });
    selector.reportFail(attemptUrl, reason);
  }

  function confirmAttempt() {
    attemptGotFrame = true;
    if (!selector || attemptReported) return;
    attemptReported = true;
    lastAttemptFailed = false;
    candidateCycle.clear();
    clearAttemptTimers();
    trace("candidate-ok", { via: attemptUrl });
    selector.reportOk(attemptUrl, Date.now() - attemptStartedAt);
  }

  // Попытка не удалась без close от сокета (таймаут рукопожатия, молчание после open):
  // сокет отцепляем, а автомат проводим по уже существующему пути connecting|connected →
  // dropped → backoff, чтобы переход к следующему адресу шёл общей паузой.
  function abortAttempt(reason) {
    failAttempt(reason);
    clearAttemptTimers();
    retireSocket();
    clearHeartbeat();
    if (stableTimer) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }
    lastClose = { code: null, reason, at: Date.now() };
    apply("ERROR");
    apply("CLOSE");
  }

  const messageHandlers = [];

  function addMessageHandler(handler) {
    messageHandlers.push(handler);
  }

  // Этап 2 (MESSAGE-DELIVERY-TZ.md, З2.4) — подтверждённая гипотеза: метода
  // не было вовсе. Одноразовые запросы (oneShotRequest, core/transport/
  // deadline.js) регистрируют обработчик на каждый вызов и без этого метода
  // не могли его снять — навсегда оставался в цепочке до конца сессии
  // (дёшево по CPU на сообщение, но растёт без ограничения за долгую сессию).
  function removeMessageHandler(handler) {
    const idx = messageHandlers.indexOf(handler);
    if (idx !== -1) messageHandlers.splice(idx, 1);
  }

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (heartbeatWatchdogTimer) {
      clearTimeout(heartbeatWatchdogTimer);
      heartbeatWatchdogTimer = null;
    }
    if (heartbeatHandler) {
      removeMessageHandler(heartbeatHandler);
      heartbeatHandler = null;
    }
  }

  function scheduleHeartbeat() {
    if (!heartbeatIntervalMs) return;
    heartbeatTimer = setTimeout(sendHeartbeat, heartbeatIntervalMs);
    if (typeof heartbeatTimer?.unref === "function") heartbeatTimer.unref();
  }

  function sendHeartbeat() {
    heartbeatTimer = null;
    // authenticating — тоже "живо" (обмен идёт), просто REQ {limit:0} может
    // сейчас закрыться auth-required и повторно уйти после AUTH_OK/AUTH_FAIL
    // (replayActiveReqs) — heartbeat туда специально НЕ попадает (см. send()
    // ниже, activeReqs его не помнит), но сама попытка безвредна.
    if (!OPEN_PHASES.has(machine.current)) return;
    const subId = "hb-" + Math.random().toString(36).slice(2);
    heartbeatHandler = (msg) => {
      if (msg[0] !== "EOSE" || msg[1] !== subId) return false;
      trace("heartbeat-ok", { subId });
      // NIP-01 limit режет только начальную выборку. REQ {limit:0} без kinds
      // остаётся живой подпиской на все последующие события. Раньше CLOSE не
      // слался: за час сессии на одном сокете копились сотни REQ, strfry
      // отвечал "too many concurrent REQs", и OK на публикацию (комментарий
      // с вложением) не успевал за 8с, хотя событие уже лежало на реле.
      try {
        ws.send(JSON.stringify(["CLOSE", subId]));
      } catch {
        // сокет уже закрывается — подписки умрут вместе с ним
      }
      clearHeartbeat();
      scheduleHeartbeat();
      return true;
    };
    addMessageHandler(heartbeatHandler);
    try {
      // Мимо send() намеренно — {limit:0} не подписка, которую нужно
      // запоминать в activeReqs и реплеить после reconnect (withResumedSince
      // добавил бы ей since, relay ответил бы тем же пустым EOSE смысла ради).
      ws.send(JSON.stringify(["REQ", subId, { limit: 0 }]));
    } catch {
      return; // ws уже не готов — обычный onclose/onerror разберётся сам
    }
    heartbeatWatchdogTimer = setTimeout(() => {
      trace("heartbeat-timeout", { subId });
      clearHeartbeat();
      // EOSE не пришёл за heartbeatTimeoutMs — соединение "тихо" зависло
      // (readyState всё ещё OPEN, но relay нас не слышит). ws.close()
      // синхронно зовёт наш же onclose ниже -> apply("CLOSE") ->
      // scheduleReconnect() — тот же путь, что при обычном обрыве.
      ws?.close();
    }, heartbeatTimeoutMs);
    if (typeof heartbeatWatchdogTimer?.unref === "function") heartbeatWatchdogTimer.unref();
  }

  const externalState = () => EXTERNAL_STATE[machine.current];

  function apply(event) {
    return machine.send(event);
  }

  // Эффекты переходов. Порядок как раньше: сначала наружу (onStateChange), потом сокет/таймер.
  function afterTransition(r, event) {
    const prev = EXTERNAL_STATE[r.from];
    const next = EXTERNAL_STATE[r.to];
    if (prev !== next) onStateChange?.(next, prev);
    if (r.internal) return;
    if (r.from === "backoff") cancelReconnect(); // RETRY уже снял таймер; CONNECT/STOP — снимаем
    if (r.to === "backoff") scheduleReconnect();
    if (r.to === "connecting") openSocket(event === "RETRY" ? "retry" : "connect");
  }

  function cancelReconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    cancelReconnect(); // один таймер паузы на соединение, не два
    // Адрес не ответил, а в круге есть непробованный — следующий почти сразу; полный круг
    // без успеха и обычный обрыв рабочего соединения — обычная экспонента.
    const quick = selector && lastAttemptFailed && selector.hasUntried(candidateCycle);
    const delay = quick ? QUICK_NEXT_CANDIDATE_MS : computeBackoffDelay(reconnectAttempt, backoff);
    reconnectAttempt += 1;
    trace("reconnect-scheduled", { attempt: reconnectAttempt, delayMs: Math.round(delay) });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      apply("RETRY");
    }, delay);
    // Как stableTimer и heartbeat: в Node таймер не должен держать прогон
    // тестов. В браузере setTimeout — число, unref нет.
    if (typeof reconnectTimer?.unref === "function") reconnectTimer.unref();
  }

  // Прежний сокет (ошибка без close, или close() с поздним onclose в браузере) — отцепить и
  // закрыть: его поздние события не должны трогать новый сокет, и двух живых сокетов не бывает.
  function retireSocket() {
    const old = ws;
    ws = null;
    if (!old) return;
    old.onopen = old.onclose = old.onerror = old.onmessage = null;
    if (old.readyState === 0 || old.readyState === 1) {
      try {
        old.close();
      } catch {
        // уже закрывается
      }
    }
  }

  function connect() {
    if (!machine.can("CONNECT")) {
      throw new Error(`relay-pool: connect() недоступен в состоянии "${externalState()}" (${machine.current})`);
    }
    apply("CONNECT");
  }

  function openSocket() {
    if (selector) selector.clearActive(attemptUrl);
    clearAttemptTimers();
    selector = options.endpointSelector !== undefined ? options.endpointSelector : getEndpointSelector(url);
    attemptUrl = selector ? selector.pick(candidateCycle) : url;
    attemptStartedAt = Date.now();
    attemptGotFrame = false;
    attemptReported = false;
    probeSubId = null;
    if (selector) trace("connect-attempt", { via: attemptUrl });
    else trace("connect-attempt", {});
    if (stableTimer) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }
    clearHeartbeat();
    retireSocket();
    const socket = new WebSocketImpl(attemptUrl);
    ws = socket;
    // Событие сокета, который уже не текущий, — мимо автомата.
    const current = () => ws === socket;
    const connectTimeout = options.connectTimeoutMs ?? (selector ? DEFAULT_CONNECT_TIMEOUT_MS : 0);
    if (connectTimeout > 0) {
      // В connecting таймаута у автомата нет: рукопожатие в «чёрной дыре» висело бы минуты.
      connectTimer = unrefTimer(
        setTimeout(() => {
          connectTimer = null;
          if (!current() || machine.current !== "connecting") return;
          trace("connect-timeout", { ms: connectTimeout });
          abortAttempt("connect-timeout");
        }, connectTimeout),
      );
    }
    socket.onopen = () => {
      if (!current()) return;
      trace("open", {});
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (selector) {
        // Рукопожатие прошло, но «чёрная дыра» может быть уже за ним: ждём любой кадр
        // (AUTH-вызов, EOSE нашего REQ). Нет кадров — шлём пустой REQ сами; тишина после него —
        // адрес мёртв.
        firstFrameTimer = unrefTimer(
          setTimeout(() => {
            firstFrameTimer = null;
            if (!current() || attemptGotFrame) return;
            probeSubId = "ff-" + Math.random().toString(36).slice(2);
            try {
              socket.send(JSON.stringify(["REQ", probeSubId, { limit: 0 }]));
            } catch {
              return; // сокет уже закрывается — разберёт onclose
            }
            firstFrameDeadlineTimer = unrefTimer(
              setTimeout(() => {
                firstFrameDeadlineTimer = null;
                if (!current() || attemptGotFrame) return;
                trace("first-frame-timeout", {});
                abortAttempt("no-frames");
              }, options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS),
            );
          }, options.firstFrameProbeMs ?? FIRST_FRAME_PROBE_MS),
        );
      }
      // TZ-recovery-policy.md §5 — НЕ сбрасываем reconnectAttempt сразу здесь
      // (это и была причина 11 циклов за 14с в 10-LIVE-INCIDENT §11.5: onopen
      // срабатывал даже для соединения, прожившего доли секунды, экспонента
      // ни разу не успевала вырасти). Сброс — только после RECONNECT_STABLE_MS
      // непрерывной жизни; onclose ниже эту отложенную задачу отменяет.
      stableTimer = setTimeout(() => {
        stableTimer = null;
        reconnectAttempt = 0;
      }, RECONNECT_STABLE_MS);
      // Node (тесты, которые не доводят соединение до close()) — не держать
      // процесс живым диагностическим/бухгалтерским таймером; в браузере
      // setTimeout возвращает число без .unref, ветка просто не выполняется
      // (тот же приём, что уже применён в src/core/diag/call-trace.js).
      if (typeof stableTimer?.unref === "function") stableTimer.unref();
      // Снимок ДО apply("OPEN"): сам переход синхронно уведомляет подписчика
      // (onStateChange -> send(REQ)), и он уже кладёт новый REQ в activeReqs.
      // Реплеим только то, что было активно ДО этого коннекта (переподключение
      // после обрыва/AUTH), иначе только что отправленный REQ уходит дважды.
      // Пул подсказывает REQ, которые этот член пропустил, пока сокет был закрыт
      // (остров открылся позже официального). Без этого комментарий канала и
      // сигнал подписки лежат на острове, а автор их не видит.
      if (typeof options.collectMissedReqs === "function") {
        try {
          adoptLiveReqs(options.collectMissedReqs());
        } catch {
          // список живых REQ — подсказка, не причина оборвать открытие
        }
      }
      const reqsBeforeOpen = new Map(activeReqs);
      apply("OPEN");
      replayActiveReqs(reqsBeforeOpen);
      if (onTrace && reqsBeforeOpen.size > 0) trace("resubscribe", { subIds: [...reqsBeforeOpen.keys()] });
      scheduleHeartbeat();
    };
    socket.onclose = (evt) => {
      if (!current()) return;
      trace("close", { code: evt?.code, reason: evt?.reason });
      lastClose = { code: evt?.code ?? null, reason: evt?.reason || "", at: Date.now() };
      if (stableTimer) {
        clearTimeout(stableTimer);
        stableTimer = null;
      }
      clearHeartbeat();
      if (selector) {
        // Закрыли мы сами (close()) — это не отказ адреса.
        if (machine.current !== "closed") failAttempt(`closed-${evt?.code ?? "x"}`);
        clearAttemptTimers();
        selector.clearActive(attemptUrl);
      }
      apply("CLOSE"); // -> backoff (пауза и новая попытка) | down | в closed — ничего
    };
    socket.onerror = (evt) => {
      if (!current()) return;
      trace("error", { message: evt?.message });
      if (selector && machine.current === "connecting") failAttempt("error");
      apply("ERROR");
    };
    socket.onmessage = (evt) => {
      if (!current()) return;
      const data = evt?.data;
      if (typeof data !== "string" || data.length > MAX_RELAY_FRAME_CHARS) return;
      if (!attemptGotFrame) confirmAttempt();
      noteRelayFrame(url); // индикатор статуса: сокет жив и кадры идут (relay-activity.js)
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (!Array.isArray(msg)) return;
      if (probeSubId && msg[0] === "EOSE" && msg[1] === probeSubId) {
        // Наш пустой REQ из проверки первого кадра: ответ получен, подписку закрываем.
        probeSubId = null;
        try {
          socket.send(JSON.stringify(["CLOSE", msg[1]]));
        } catch {
          // сокет закрывается
        }
        return;
      }
      try {
        onMessage?.(msg);
        for (const handler of messageHandlers) {
          if (handler(msg)) break;
        }
      } catch {
        // Исключение обработчика не должно покидать onmessage: следующий кадр
        // того же сокета ещё нужен.
      }
    };
  }

  function send(msgArray) {
    if (!OPEN_PHASES.has(machine.current)) {
      throw new Error(`relay-pool: send() недоступен в состоянии "${externalState()}"`);
    }
    if (msgArray[0] === "REQ") activeReqs.set(msgArray[1], msgArray);
    else if (msgArray[0] === "CLOSE") activeReqs.delete(msgArray[1]);
    ws.send(JSON.stringify(msgArray));
  }

  // TZ-recovery-policy.md §5 — возобновлять от метки последнего события.
  // since включительно (не lastSeen+1): offer и первые ICE часто уходят в
  // ту же секунду, +1 терял бы пачку. Повтор безвреден (restart-флаг, ICE).
  function withResumedSince(req) {
    const subId = req[1];
    // incoming-giftwrap хранится на relay и идемпотентен у получателя (I1).
    // since по «увиденному» отрезал событие, которое обработчик не применил,
    // до следующего полного входа. Остальные подписки не трогаем.
    if (subId === "incoming-giftwrap") return req;
    // Этап 3 (З3.5) — предпочитаем явно подтверждённый водяной знак ОБРАБОТКИ
    // (reportProcessed), если вызывающий код его вообще репортит для этого
    // subId; иначе — прежнее поведение (водяной знак "видел", без изменений
    // для всех подписчиков, которые reportProcessed не зовут).
    const lastSeen = processedWatermarkBySubId.get(subId) ?? lastEventCreatedAtBySubId.get(subId);
    // Ни одного EVENT по этой подписке ещё не было: первый REQ не успел
    // завершиться. «Обрыв − 10с» сужал и явный since (incremental-sync:
    // свои группы, журнал файлов), и полный снимок (гранты долей и каналов,
    // discovery, профили). Сохранённое старше 10 секунд не приезжало до
    // нового входа. Повтор того же REQ безопасен: обработчик этих подписок
    // идемпотентен, а kind 445/звонки в эту ветку попадают только если по
    // ним ещё не было ни одного события — это тот же первый запрос.
    if (lastSeen === undefined) return req;
    const held = oldestCursorHold(subId);
    const resumeSince = held !== undefined && held < lastSeen ? held : lastSeen;
    const [type, id, ...filters] = req;
    const patchedFilters = filters.map((f) => (typeof f?.since === "number" && f.since >= resumeSince ? f : { ...f, since: resumeSince }));
    return [type, id, ...patchedFilters];
  }

  function replayActiveReqs(snapshot = activeReqs) {
    for (const req of snapshot.values()) {
      ws.send(JSON.stringify(withResumedSince(req)));
    }
  }

  // Этап 3 (З3.5) — вызывающий код (transport.js) репортит created_at
  // события, которое он ДЕЙСТВИТЕЛЬНО обработал (успех, дедуп по
  // processedGroupEvents — не "прочитал из сокета"). Монотонно: меньший/
  // равный уже известному watermark'у не откатывает его назад (defensive —
  // redelivery/переупорядоченный батч не должен двигать знак в прошлое).
  // Метку двигаем только у подписки, которая на этом сокете уже есть.
  // Иначе чужое реле (официальное) ставит since члену, который REQ ещё не
  // видел: когда остров наконец откроется, события только с острова и старше
  // этой метки (комментарий, общий чат) он уже не отдаст.
  function noteVerified(subId, createdAt) {
    if (!activeReqs.has(subId)) return;
    advanceWatermark(lastEventCreatedAtBySubId, subId, createdAt);
  }

  function reportProcessed(subId, createdAt) {
    if (!activeReqs.has(subId)) return;
    advanceWatermark(processedWatermarkBySubId, subId, createdAt);
  }

  function dropSub(subId) {
    activeReqs.delete(subId);
    lastEventCreatedAtBySubId.delete(subId);
    processedWatermarkBySubId.delete(subId);
    cursorHoldsBySubId.delete(subId);
  }

  // Живые REQ пула. Подписка, которую этот член так и не получал, сюда не
  // попадает, пока сокет закрыт: CLOSE в него не ушёл, а старый REQ иначе
  // воскрес бы при открытии.
  function adoptLiveReqs(reqs) {
    const live = new Map();
    for (const req of reqs ?? []) {
      if (!Array.isArray(req) || req[0] !== "REQ" || typeof req[1] !== "string") continue;
      live.set(req[1], req);
    }
    for (const subId of [...activeReqs.keys()]) {
      if (!live.has(subId)) dropSub(subId);
    }
    for (const [subId, req] of live) activeReqs.set(subId, req);
  }

  function forgetReq(subId) {
    if (typeof subId === "string") dropSub(subId);
  }

  function oldestCursorHold(subId) {
    const holds = cursorHoldsBySubId.get(subId);
    if (!holds || holds.size === 0) return undefined;
    let min = Infinity;
    for (const createdAt of holds.values()) {
      if (createdAt < min) min = createdAt;
    }
    return min === Infinity ? undefined : min;
  }

  function holdCursor(subId, eventId, createdAt) {
    if (!eventId) return;
    const capped = clampRelayCreatedAt(createdAt);
    if (capped === null) return;
    let holds = cursorHoldsBySubId.get(subId);
    if (!holds) {
      holds = new Map();
      cursorHoldsBySubId.set(subId, holds);
    }
    holds.set(eventId, capped);
  }

  function releaseCursor(subId, eventId) {
    const holds = cursorHoldsBySubId.get(subId);
    if (!holds) return;
    holds.delete(eventId);
    if (holds.size === 0) cursorHoldsBySubId.delete(subId);
  }

  // «Связь вернулась» (online, возврат из фона, Capacitor resume — transport-resume.js): не ждать
  // паузы переподключения (до 30 с) и следующего пульса (до 25 + 10 с). Мёртвое соединение —
  // переподключиться сейчас и с первой паузы (сеть сменилась, старая экспонента не про неё);
  // живое на вид — пульс сейчас: после смены сети сокет часто «зомби», сторож пульса его закроет.
  function wake() {
    const phase = machine.current;
    if (phase === "idle" || phase === "closed") return "idle";
    if (phase === "dropped" || phase === "backoff" || phase === "down") {
      reconnectAttempt = 0;
      trace("wake-reconnect", {});
      apply("CONNECT"); // backoff: таймер паузы снимается при выходе
      return "reconnect";
    }
    if (phase === "connecting") return "pending";
    if (heartbeatHandler) return "pinging"; // пульс уже ждёт ответа — его сторож всё решит
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    trace("wake-ping", {});
    sendHeartbeat();
    return "ping";
  }

  // Публикация не дождалась OK, а readyState всё ещё OPEN (зомби).
  // Тот же путь, что сторож пульса: close сокета → onclose → переподключение.
  // Намеренный close() соединения сюда не входит — тот ставит STOP и не зовёт снова.
  function dropSocket(reason) {
    const socket = ws;
    if (!socket || (socket.readyState !== 0 && socket.readyState !== 1)) return false;
    trace("publish-timeout-drop", { reason: reason || "publish-timeout" });
    try {
      socket.close();
    } catch {
      return false;
    }
    return true;
  }

  function close() {
    apply("STOP");
    activeReqs.clear();
    lastEventCreatedAtBySubId.clear();
    processedWatermarkBySubId.clear();
    cursorHoldsBySubId.clear();
    cancelReconnect();
    clearAttemptTimers();
    selector?.clearActive(attemptUrl);
    if (stableTimer) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }
    clearHeartbeat();
    // Синхронный onclose (тест, часть браузеров) ещё дойдёт сюда и запишет lastClose — в closed
    // CLOSE игнорируется; поздний асинхронный после нового connect() отсечёт current().
    ws?.close();
  }

  const api = {
    getState: externalState,
    // Подробная фаза автомата (idle/backoff/dropped/down/closed видны наружу как disconnected).
    getPhase: () => machine.current,
    getUrl: () => url,
    // Адрес, на который реально открыт (или открывается) сокет; без запасных адресов — сам url.
    getVia: () => attemptUrl,
    // Снимок запасных адресов для экрана диагностики; null — список не задан.
    getCandidates: () => (selector ?? getEndpointSelector(url))?.snapshot() ?? null,
    // Есть ли ещё непробованный адрес в текущем круге (для one-shot с автопереходом).
    hasUntriedCandidate: () => Boolean(selector?.hasUntried(candidateCycle)),
    getLastClose: () => lastClose,
    addMessageHandler,
    removeMessageHandler,
    connect,
    send,
    noteVerified,
    reportProcessed,
    holdCursor,
    releaseCursor,
    forgetReq,
    reportAuthChallenge: () => apply("AUTH_CHALLENGE"),
    // Поздний AUTH_OK/AUTH_FAIL (сокет уже сменился или закрыт) — без повтора REQ в мёртвый сокет.
    reportAuthOk: () => {
      if (apply("AUTH_OK").kind === "transition") replayActiveReqs();
    },
    // Этап 2 (З2.5) — раньше AUTH_FAIL переводил в "connected" БЕЗ повтора
    // активных подписок: REQ, закрытый relay'ем как auth-required ДО AUTH,
    // так и оставался закрытым навсегда — ensureChatEstablished/fetchProfiles
    // и т.п. висели бы до собственного таймаута (oneShotRequest), не получив
    // ни одного EVENT. AUTH_OK уже реплеил — тот же приём здесь, независимо
    // от исхода AUTH: реле, скорее всего, всё равно готово обслуживать
    // НЕ-restricted подписки, отказ AUTH не должен молчаливо хоронить их все.
    reportAuthFail: () => {
      if (apply("AUTH_FAIL").kind !== "transition") return;
      replayActiveReqs();
      trace("auth-fail-replay", {});
    },
    reportAuthTimeout: () => apply("TIMEOUT"),
    reportSubscribed: () => apply("SUBSCRIBE_OK"),
    wake,
    dropSocket,
    close,
  };
  machine = createMachine(RELAY_CONNECTION_MACHINE, {
    context: { autoReconnect },
    onTransition: afterTransition,
    // Событие, запрещённое таблицей, — ошибка логики; журнал, а не исключение посреди onclose.
    onForbidden: (msg) => trace("fsm-forbidden", { message: msg }),
  });
  if (options.privKey) {
    addMessageHandler(createAuthHandler(api, url, options.privKey));
  }
  return api;
}

// createRelayPool — DESIGN.md, раздел "Этап 58". Реализует РОВНО ТОТ ЖЕ
// интерфейс, что createRelayConnection (getState/getUrl/addMessageHandler/
// connect/send/close) — publisher.js/subscriber.js и весь signals/transport.js
// не отличают пул от одного соединения (инвариант "fake-connection", см.
// DESIGN.md). entries[i] и connections[i] — параллельные массивы, индекс
// связывает роль (read/write) с конкретным createRelayConnection.
const STATE_RANK = ["disconnected", "connecting", "authenticating", "connected", "subscribed"];

export function createRelayPool(entries, options = {}) {
  if (entries.length === 0) {
    throw new Error("relay-pool: createRelayPool требует непустой список entries");
  }

  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
  const backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
  const autoReconnect = options.autoReconnect ?? true;
  const onStateChange = options.onStateChange;

  // Инвариант П1 (DESIGN.md) — состояние пула ВСЕГДА пересчитывается заново
  // как max по STATE_RANK среди ЖИВЫХ состояний членов, не защёлкивается.
  function aggregateState() {
    let best = "disconnected";
    for (const connection of connections) {
      if (STATE_RANK.indexOf(connection.getState()) > STATE_RANK.indexOf(best)) {
        best = connection.getState();
      }
    }
    return best;
  }

  let lastReportedState = "disconnected";
  function handleMemberStateChange() {
    // Агрегат может не измениться (один член упал, другой ещё subscribed).
    // Баннер сопряжённого релея читает состав, поэтому колбэк — каждый раз.
    options.onMembers?.();
    const next = aggregateState();
    if (next !== lastReportedState) {
      const prev = lastReportedState;
      lastReportedState = next;
      onStateChange?.(next, prev);
    }
  }

  function collectMissedReqs() {
    return [...liveReqs.values()];
  }

  const connections = entries.map((entry) =>
    createRelayConnection(entry.url, {
      WebSocketImpl,
      backoff,
      autoReconnect,
      privKey: options.privKey,
      onStateChange: handleMemberStateChange,
      onTrace: options.onTrace,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs,
      connectTimeoutMs: options.connectTimeoutMs,
      endpointSelector: options.endpointSelector,
      // write-only член REQ не читает. Опоздавший read-член забирает живые подписки.
      collectMissedReqs: entry.read ? collectMissedReqs : undefined,
    }),
  );

  // Инвариант П3/П4 (DESIGN.md) — дедуп EVENT по (subId,id), EOSE "первый —
  // финальный". Общее для ВСЕХ зарегистрированных через addMessageHandler
  // обработчиков пула (не per-registration — иначе вторая регистрация видела
  // бы событие как "уже поглощённое" первой, ломая first-match-wins).
  const seenEventIds = new Map(); // subId -> Set<eventId>
  const seenEose = new Set(); // subId, для которых EOSE уже проброшен наверх
  // REQ, которые пул уже разослал. Член, открывшийся позже, забирает их
  // на onopen (collectMissedReqs). CLOSE снимает запись, даже если сокет
  // члена ещё не принял кадр.
  const liveReqs = new Map();

  const poolHandlers = [];
  function addMessageHandler(handler) {
    poolHandlers.push(handler);
  }

  // Этап 2 (З2.4) — симметрично addMessageHandler, тот же приём, что
  // createRelayConnection выше. publisher.js/subscriber.js/oneShotRequest не
  // отличают пул от одного соединения (инвариант "fake-connection", DESIGN.md).
  function removeMessageHandler(handler) {
    const idx = poolHandlers.indexOf(handler);
    if (idx !== -1) poolHandlers.splice(idx, 1);
  }

  function dispatchToPoolHandlers(msg, sourceUrl) {
    for (const handler of poolHandlers) {
      if (handler(msg, sourceUrl)) break;
    }
  }

  function onMemberMessage(msg, sourceUrl) {
    const type = msg[0];
    // Живой баг (найден live-тестом, 2026-10-03): heartbeat (relay-pool.js
    // createRelayConnection, sendHeartbeat) регистрирует СВОЙ heartbeatHandler
    // через ТОТ ЖЕ connection.addMessageHandler, что и эта функция — на одном
    // connection-уровневом messageHandlers массиве, диспетчер которого
    // (createRelayConnection's ws.onmessage) идёт по циклу "первый вернувший
    // true — последний" (for...of + break). onMemberMessage регистрируется
    // ПЕРВЫМ (на создании пула) и раньше безусловно возвращала true для
    // ЛЮБОГО EVENT/EOSE — heartbeatHandler (добавляется ПОЗЖЕ, на каждый цикл)
    // физически не мог получить СВОЙ же EOSE. Результат: каждый heartbeat
    // гарантированно таймаутился, соединение форсированно переподключалось
    // каждые ~(heartbeatIntervalMs+heartbeatTimeoutMs), НЕПРЕРЫВНО, всю жизнь
    // сессии — живые подписки (gift-wrap заявки/accept, discovery "Кто здесь")
    // попадали в эту гонку и теряли события до полного релогина (холодный REQ
    // без since). Фикс — явно не трогать "hb-"-подписки, они не дело пула.
    if (typeof msg[1] === "string" && msg[1].startsWith("hb-")) return false;
    if (type === "EVENT") {
      const subId = msg[1];
      const event = msg[2];
      if (event == null || typeof event !== "object" || typeof event.id !== "string" || event.id.length === 0) return true;
      let seen = seenEventIds.get(subId);
      if (!seen) {
        seen = new Set();
        seenEventIds.set(subId, seen);
      }
      if (seen.has(event.id)) return true; // поглощено — не давать остальным обработчикам ЭТОГО соединения увидеть тоже
      rememberSeen(seen, event.id);
      dispatchToPoolHandlers(msg, sourceUrl);
      return true;
    }
    if (type === "EOSE") {
      const subId = msg[1];
      if (seenEose.has(subId)) return true;
      seenEose.add(subId);
      dispatchToPoolHandlers(msg, sourceUrl);
      return true;
    }
    dispatchToPoolHandlers(msg, sourceUrl);
    return true;
  }

  for (let i = 0; i < connections.length; i++) {
    const url = entries[i].url;
    connections[i].addMessageHandler((msg) => onMemberMessage(msg, url));
  }

  function send(msgArray, sendOptions) {
    const onlyUrl = sendOptions?.url ? normalizeRelayUrl(sendOptions.url) : "";
    const role = msgArray[0] === "REQ" || msgArray[0] === "CLOSE" ? "read" : "write";
    // Точечный кадр (только один url) не является живой подпиской пула.
    if (!onlyUrl && msgArray[0] === "REQ") liveReqs.set(msgArray[1], msgArray);
    if (!onlyUrl && msgArray[0] === "CLOSE") liveReqs.delete(msgArray[1]);
    let sentToAny = false;
    for (let i = 0; i < entries.length; i++) {
      if (!entries[i][role]) continue;
      if (onlyUrl && normalizeRelayUrl(entries[i].url) !== onlyUrl) continue;
      try {
        connections[i].send(msgArray);
        sentToAny = true;
      } catch {
        // Сокет ещё закрыт. CLOSE всё равно забываем: иначе при открытии
        // член реплеит подписку, которую пул уже снял.
        if (!onlyUrl && msgArray[0] === "CLOSE") connections[i].forgetReq?.(msgArray[1]);
      }
    }
    if (!sentToAny) {
      throw new Error(onlyUrl ? `relay-pool: нет готового ${role}-соединения ${onlyUrl}` : `relay-pool: нет готового ${role}-соединения`);
    }
    // Повторный REQ того же subId — новая подписка. Реплей после обрыва
    // идёт через connection.send, не сюда, и второй EOSE бэклога не будит.
    if (msgArray[0] === "REQ") seenEose.delete(msgArray[1]);
  }

  function connect() {
    for (const connection of connections) connection.connect();
  }

  // Разбудить каждого члена пула (см. createRelayConnection.wake) — ответы по порядку entries.
  function wake() {
    return connections.map((connection) => connection.wake());
  }

  function close() {
    seenEventIds.clear();
    seenEose.clear();
    liveReqs.clear();
    for (const connection of connections) connection.close();
  }

  // Этап 3 (З3.5) — водяной знак ОБРАБОТКИ per-subId. Соединение само
  // игнорирует метку, если этой подписки на нём ещё нет: опоздавший член
  // не должен получить since от релея, который событие уже видел.
  function noteVerified(subId, createdAt) {
    for (const connection of connections) connection.noteVerified(subId, createdAt);
  }

  function reportProcessed(subId, createdAt) {
    for (const connection of connections) connection.reportProcessed(subId, createdAt);
  }

  function holdCursor(subId, eventId, createdAt) {
    for (const connection of connections) connection.holdCursor(subId, eventId, createdAt);
  }

  function releaseCursor(subId, eventId) {
    for (const connection of connections) connection.releaseCursor(subId, eventId);
  }

  function forgetSeen(subId, eventId) {
    seenEventIds.get(subId)?.delete(eventId);
  }

  function getUrl() {
    return entries
      .filter((e) => e.write)
      .map((e) => e.url)
      .join(",");
  }

  return {
    getState: aggregateState,
    getUrl,
    // Диагностика: агрегат getState() отвечает "хоть что-то живо?", а
    // человеку на экране нужно "какое именно реле молчит". Отдаём копию
    // (map по connections), а не сами connection-объекты — снаружи пул
    // доступен только на чтение.
    getMembers: () =>
      entries.map((entry, i) => ({
        url: entry.url,
        read: !!entry.read,
        write: !!entry.write,
        state: connections[i].getState(),
        phase: connections[i].getPhase(),
        lastClose: connections[i].getLastClose?.() ?? null,
        via: connections[i].getVia?.() ?? entry.url,
        candidates: connections[i].getCandidates?.() ?? null,
      })),
    addMessageHandler,
    removeMessageHandler,
    connect,
    send,
    noteVerified,
    reportProcessed,
    holdCursor,
    releaseCursor,
    forgetSeen,
    wake,
    dropWriteSockets(reason) {
      for (let i = 0; i < entries.length; i++) {
        if (!entries[i].write) continue;
        connections[i].dropSocket?.(reason);
      }
    },
    close,
  };
}

// Этап 60 — доставка на relay ПОЛУЧАТЕЛЯ (не входящий в собственный пул,
// этап 58): эфемерное one-shot соединение, не постоянное. connect() ->
// дождаться "connected" реактивно (через onStateChange, БЕЗ поллинга) ->
// publish(event) -> close() сразу после ответа, успешного или нет.
// Запасные адреса для one-shot: сокет закрылся до подключения, а непробованный адрес остался —
// пробуем следующий в том же вызове (общий срок растёт на время ожидания рукопожатия).
function oneShotBudgetMs(url, timeoutMs, options) {
  const sel = options.endpointSelector !== undefined ? options.endpointSelector : getEndpointSelector(url);
  if (!sel) return timeoutMs;
  return timeoutMs + Math.min(sel.candidateCount() - 1, 2) * (options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
}

function retryNextCandidate(connection, state, isSettled) {
  if (state !== "disconnected" || isSettled() || !connection.hasUntriedCandidate()) return;
  // Из onStateChange нельзя заново входить в автомат посреди перехода.
  setTimeout(() => {
    if (isSettled()) return;
    try {
      connection.connect();
    } catch {
      // уже подключается/закрыт
    }
  }, 0);
}

export function publishToRelay(url, event, options = {}) {
  const timeoutMs = oneShotBudgetMs(url, options.timeoutMs ?? 8000, options);

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const connection = createRelayConnection(url, {
      WebSocketImpl: options.WebSocketImpl,
      autoReconnect: false,
      heartbeatIntervalMs: 0, // эфемерное соединение, закрывается раньше первого heartbeat
      connectTimeoutMs: options.connectTimeoutMs,
      endpointSelector: options.endpointSelector,
      onStateChange: (state) => {
        retryNextCandidate(connection, state, () => settled);
        if (settled || state !== "connected") return;
        settled = true;
        clearTimeout(timer);
        // batchSize:1 — НАЙДЕНО ПРИ НАПИСАНИИ ТЕСТА: publisher.js's дефолтный
        // batchWindowMs (200мс) означал бы, что одиночное событие ждёт таймер,
        // а не отправляется сразу же после connected. Здесь батчить нечего —
        // ровно одно событие на эфемерное соединение, которое сразу закрывается.
        const publisher = createPublisher(connection, { batchSize: 1 });
        connection.addMessageHandler(publisher.handleMessage);
        publisher.publish(event).then(
          (result) => {
            connection.close();
            resolve(result);
          },
          (err) => {
            connection.close();
            reject(err);
          },
        );
      },
    });

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      connection.close();
      reject(new Error(`publishToRelay: таймаут подключения к ${url}`));
    }, timeoutMs);

    connection.connect();
  });
}

// Этап 61 — симметрично publishToRelay: эфемерное one-shot соединение, но
// для ЧТЕНИЯ (bootstrap-обнаружение relay-списка при первом входе на
// устройстве). REQ со случайным subId -> собрать EVENT до EOSE -> close().
// Пустой массив — валидный исход ("ничего не нашлось"), отличим от таймаута
// подключения (reject) — вызывающая сторона обязана различать эти два случая.
export function fetchFromRelay(url, filters, options = {}) {
  const timeoutMs = oneShotBudgetMs(url, options.timeoutMs ?? 8000, options);

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const events = [];

    const connection = createRelayConnection(url, {
      WebSocketImpl: options.WebSocketImpl,
      autoReconnect: false,
      heartbeatIntervalMs: 0, // эфемерное соединение, закрывается раньше первого heartbeat
      connectTimeoutMs: options.connectTimeoutMs,
      endpointSelector: options.endpointSelector,
      onStateChange: (state) => {
        retryNextCandidate(connection, state, () => settled);
        if (settled || state !== "connected") return;
        const subId = "fetch-" + Math.random().toString(36).slice(2);
        connection.addMessageHandler((msg) => {
          if (msg[0] === "EVENT" && msg[1] === subId) {
            events.push(msg[2]);
            return true;
          }
          if (msg[0] === "EOSE" && msg[1] === subId) {
            if (settled) return true;
            settled = true;
            clearTimeout(timer);
            connection.close();
            resolve(events);
            return true;
          }
          return false;
        });
        connection.send(["REQ", subId, ...filters]);
      },
    });

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      connection.close();
      reject(new Error(`fetchFromRelay: таймаут подключения к ${url}`));
    }, timeoutMs);

    connection.connect();
  });
}
