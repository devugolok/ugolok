const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_BATCH_WINDOW_MS = 200;
// Срок одного шага цепочки (verifyBatch + onBatch). Шаг, не уложившийся в срок,
// НЕ отменяется (отменить чужой await нельзя), но цепочка его больше не ждёт:
// следующий батч того же subId идёт дальше. Живой баг 2026-10-20 — один зависший
// шаг навсегда останавливал подписку, и открытый чат не получал новых сообщений.
// Курсор since такой шаг не двигает (noteVerified только после успеха), так что
// повторная подписка доставит события снова.
export const DEFAULT_STEP_TIMEOUT_MS = 45_000;
// Повторный subscribe того же subId ждёт хвост цепочки (392edf5), но не дольше
// этого: дольше — хвост считается застрявшим и отбрасывается.
export const DEFAULT_STUCK_CHAIN_MS = 30_000;

export function createSubscriber(connection, options) {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const batchWindowMs = options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
  const verifyBatch = options.verifyBatch;
  const onBatch = options.onBatch;
  const onEose = options.onEose;
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const stuckChainMs = options.stuckChainMs ?? DEFAULT_STUCK_CHAIN_MS;
  const onStall = options.onStall ?? ((kind, subId) => console.warn(`subscriber: ${kind} для ${subId} — шаг не уложился в срок, цепочка идёт дальше`));
  const now = options.now ?? (() => Date.now());

  // per-subId состояние очереди — подписки не должны смешивать батчи
  const queues = new Map(); // subId -> { events: [], timer }

  function getQueue(subId) {
    let q = queues.get(subId);
    if (!q) {
      q = { events: [], sources: [], timer: null };
      queues.set(subId, q);
    }
    if (!q.sources) q.sources = [];
    return q;
  }

  // Этап 74 — найдено живой проверкой (не домысел): flush() и её вызывающий код
  // (handleMessage/scheduleFlush ниже) НЕ awaits друг друга — новое событие,
  // прилетевшее ПОКА один flush() ещё внутри await verifyBatch/onBatch, планирует
  // СВОЙ независимый flush() (q.timer уже сброшен в начале текущего). Два вызова
  // onBatch того же subId могли выполняться конкурентно — потребители вроде
  // rebuildGroups (transport.js) делают "прочитать снимок -> пересчитать -> точно
  // записать", и "устаревший" вызов мог физически завершить запись ПОСЛЕ
  // "свежего", откатив состояние (живой баг: добавление участника в группу
  // терялось). Серилизуем per-subId, тот же приём, что withGroupLock's fallback
  // in-process mutex (mls-lock.js) — здесь без Web Locks: чисто внутрипроцессная
  // гонка внутри одной вкладки, межвкладочная гарантия не нужна.
  const flushChains = new Map(); // subId -> promise (хвост цепочки)

  const stepStartedAt = new Map(); // subId -> время начала текущего шага (для застрявшего хвоста)

  // Шаг с потолком по времени: зависший шаг продолжает жить сам по себе,
  // цепочка получает разрешённый промис через stepTimeoutMs.
  function bounded(subId, fn) {
    return () => {
      stepStartedAt.set(subId, now());
      // fn() зовётся синхронно (без лишнего микротакта) — порядок и тайминг шагов
      // цепочки прежние, пока шаг укладывается в срок.
      let work;
      try {
        work = fn();
      } catch (err) {
        stepStartedAt.delete(subId);
        return Promise.reject(err);
      }
      let timer;
      let settled = false;
      return new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          stepStartedAt.delete(subId);
          onStall("timeout", subId);
          resolve();
        }, stepTimeoutMs);
        if (typeof timer?.unref === "function") timer.unref();
        Promise.resolve(work).then(
          (v) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            stepStartedAt.delete(subId);
            resolve(v);
          },
          (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            stepStartedAt.delete(subId);
            reject(err);
          },
        );
      });
    };
  }

  function serializedPerSubId(subId, fn) {
    const previous = flushChains.get(subId) ?? Promise.resolve();
    const step = bounded(subId, fn);
    const next = previous.then(step, step);
    // Цепочка продолжается независимо от исхода — ошибка одного flush не должна
    // дедлочить очередь следующих (тот же принцип, что mls-lock.js).
    flushChains.set(
      subId,
      next.then(
        () => {},
        () => {},
      ),
    );
    return next;
  }

  async function flush(subId) {
    const q = queues.get(subId);
    if (!q || q.events.length === 0) return;
    if (q.timer) {
      clearTimeout(q.timer);
      q.timer = null;
    }
    const batch = q.events;
    const sources = q.sources ?? [];
    q.events = [];
    q.sources = [];

    await serializedPerSubId(subId, async () => {
      const verified = await verifyBatch(batch);
      const validEvents = [];
      const validSources = [];
      for (let i = 0; i < batch.length; i++) {
        if (!verified[i]) continue;
        validEvents.push(batch[i]);
        validSources.push(sources[i] || "");
      }
      if (validEvents.length > 0) {
        await onBatch(validEvents, subId, validSources);
      }
      // Курсор since — только после проверки подписи и вернувшегося onBatch.
      // Сырой кадр и событие с битой подписью метку не двигают.
      for (const event of validEvents) connection.noteVerified?.(subId, event.created_at);
    });
  }

  function scheduleFlush(subId) {
    const q = getQueue(subId);
    if (q.timer) return;
    q.timer = setTimeout(() => flush(subId), batchWindowMs);
    if (typeof q.timer?.unref === "function") q.timer.unref();
  }

  function subscribe(subId, filters, options) {
    const prevQueue = queues.get(subId);
    if (prevQueue?.timer) clearTimeout(prevQueue.timer);
    // Хвост прежней подписки того же subId висит дольше stuckChainMs — не ставим
    // новую подписку в очередь за ним (иначе она тоже никогда не получит событий).
    const started = stepStartedAt.get(subId);
    if (flushChains.has(subId) && started !== undefined && now() - started > stuckChainMs) {
      onStall("stuck-chain-dropped", subId);
      flushChains.delete(subId);
      stepStartedAt.delete(subId);
    }
    // Уже принятые, но ещё не сброшенные в onBatch события нельзя выбрасывать.
    // Пул помнит id (seenEventIds) и повтор того же EVENT с нового REQ не отдаст:
    // Welcome как раз переподписывает group-messages, пока первое сообщение
    // новой группы ещё сидит в окне батча. До этого переподписка его стирала.
    const carried = prevQueue?.events ?? [];
    const carriedSources = prevQueue?.sources ?? [];
    queues.set(subId, { events: carried, sources: carriedSources, timer: null });
    try {
      const only = options?.url ? { url: options.url } : undefined;
      if (only) connection.send(["REQ", subId, ...filters], only);
      else connection.send(["REQ", subId, ...filters]);
    } finally {
      // Даже если REQ не ушёл: события уже приняты пулом, выбросить их нельзя.
      if (carried.length > 0) flush(subId);
    }
  }

  function unsubscribe(subId) {
    const q = queues.get(subId);
    if (q?.timer) clearTimeout(q.timer);
    queues.delete(subId);
    // Уже идущий flush не отменяем и цепочку не обнуляем: новый subscribe
    // того же subId встаёт следом, а не параллельно. Хвост снимаем, только
    // если это всё ещё он и подписку не открыли заново.
    const chain = flushChains.get(subId);
    if (chain) {
      chain.then(() => {
        if (flushChains.get(subId) === chain && !queues.has(subId)) flushChains.delete(subId);
      });
    }
    connection.send(["CLOSE", subId]);
  }

  function handleMessage(msg, sourceUrl) {
    const [type, subId] = msg;

    if (type === "EVENT" && queues.has(subId)) {
      const [, , event] = msg;
      const q = getQueue(subId);
      q.events.push(event);
      q.sources.push(sourceUrl || "");
      if (q.events.length >= batchSize) {
        flush(subId);
      } else {
        scheduleFlush(subId);
      }
      return true;
    }

    if (type === "EOSE" && queues.has(subId)) {
      // onEose обязан сработать ПОСЛЕ того, как последний батч уже обработан
      // onBatch — иначе вызывающий код (bootstrap.js, этап 19) мог бы решить,
      // что данные готовы, пока последний батч ещё асинхронно летит.
      // Полный батч уже снят с очереди: пустой flush() его не ждёт. Страница
      // из 500 событий кратна пачке подписи (100), и догон истории видел
      // короткую страницу раньше, чем последний батч записался (NAY-89).
      Promise.resolve()
        .then(() => flush(subId))
        .then(() => flushChains.get(subId))
        .then(() => onEose?.(subId));
      return true;
    }

    return false;
  }

  return { subscribe, unsubscribe, handleMessage };
}
