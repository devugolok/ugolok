# Конечные автоматы (FSM)

Где состояний и переходов действительно много, логика записана таблицей автомата, а не набором
флагов. Движок свой, маленький, без зависимостей (XState не используем): `src/core/fsm/fsm.js`.
Проверка таблиц для тестов: `src/core/fsm/check.js`.

## Движок

```js
import { createMachine } from "src/core/fsm/fsm.js";

const m = createMachine(
	{
		id: "door",
		initial: "closed",
		final: ["broken"],                         // из них можно не выходить
		on: { SMASH: "broken" },                    // общие переходы для всех состояний
		ignore: ["PING"],                           // общее «известно, ничего не делаем»
		states: {
			closed: {
				on: { OPEN: { target: "open", guard: (ctx, p) => !ctx.locked, action: (ctx, p) => {} } },
				ignore: ["CLOSE"],                      // событие известно и здесь ничего не делает
				entry: (ctx, p, m) => {}, exit: (ctx, p, m) => {},
			},
			open: { on: { CLOSE: "closed" }, forbid: ["LOCK"] }, // forbid — здесь это ошибка логики
			broken: { ignore: ["OPEN", "CLOSE", "LOCK", "SMASH"] },
		},
	},
	{ context: { locked: false }, logSize: 50, strict: false },
);

m.send("OPEN", payload); // → { kind: "transition" | "ignored" | "forbidden", from, to }
m.state.value;           // текущее состояние — сигнал @preact/signals
m.history();             // последние переходы (если logSize > 0) — для диагностики
```

- Значение перехода: имя цели, `{ target, guard, action }` или массив таких (берётся первый,
  чей `guard` пропустил). Без `target` — переход «на месте»: `action` выполняется, `exit`/`entry` нет.
- `ignore`/`forbid` состояния перекрывают общий переход `def.on` (например, конечное состояние
  игнорирует всё).
- Ни один `guard` не пропустил — событие проигнорировано (и записано в журнал).
- Событие, которого нет ни в `on`, ни в `ignore`, ни в `forbid`, — как `forbid`: в `strict`
  бросает, иначе предупреждение. Состояние при этом не меняется.
- `send` из `action`/`entry` не вкладывается в текущий переход, а выполняется после него.
- `step(def, state, event, payload, ctx)` — чистый шаг без побочных эффектов (для чистых функций
  вроде индикатора здоровья сервиса).

## Проверка таблицы (check.js)

`checkMachine(def)` возвращает список проблем (пустой — всё хорошо). Каждый автомат проекта
проверяется тестом:

- начальное состояние и все цели переходов существуют;
- каждое состояние достижимо из начального;
- нет тупиков: из каждого состояния, кроме `final`, есть выход в другое;
- каждое событие таблицы в **каждом** состоянии либо обработано, либо явно `ignore`/`forbid`.

## Автоматы транспорта

Не один большой автомат, а три маленьких параллельных и надзиратель над ними
(`src/ui/signals/transport/supervisor.js`); под ними — автомат каждого сокета пула.

### Сокет relay — `core/transport/relay-connection-machine.js`

Один экземпляр на каждый сокет пула (`createRelayConnection` в `relay-pool.js` — драйвер: сам
сокет, пауза переподключения, пульс, повтор REQ). Это нижний уровень; автомат «Связь с relay»
ниже видит только агрегат пула.

```mermaid
stateDiagram-v2
	[*] --> idle
	idle --> connecting: CONNECT
	connecting --> connected: OPEN
	connected --> authenticating: AUTH_CHALLENGE
	authenticating --> connected: AUTH_OK / AUTH_FAIL / TIMEOUT
	connected --> subscribed: SUBSCRIBE_OK
	subscribed --> authenticating: AUTH_CHALLENGE
	subscribed --> connected: ERROR
	connecting --> dropped: ERROR
	connected --> dropped: ERROR
	authenticating --> dropped: ERROR
	connecting --> backoff: CLOSE [автопереподключение]
	connected --> backoff: CLOSE [автопереподключение]
	authenticating --> backoff: CLOSE [автопереподключение]
	subscribed --> backoff: CLOSE [автопереподключение]
	dropped --> backoff: CLOSE [автопереподключение]
	connected --> down: CLOSE [без автопереподключения]
	backoff --> connecting: RETRY (пауза вышла) / CONNECT (wake)
	dropped --> connecting: CONNECT (wake)
	down --> connecting: CONNECT
	closed --> connecting: CONNECT
	note right of closed
		STOP (close()) — из любого состояния в closed
	end note
```

Наружу (`getState`, `onStateChange`, агрегат пула, `relay-link`) — прежние пять имён:
`idle`, `dropped`, `backoff`, `down`, `closed` видны как `disconnected` (`EXTERNAL_STATE`).
Подробная фаза — `getPhase()` и `getMembers()[i].phase` (зацепка для надзирателя и диагностики).

Что держит таблица и драйвер:
- **Один сокет.** Новый сокет создаётся только при входе в `connecting`; прежний перед этим
  отцепляется и закрывается. События сокета, который уже не текущий (поздний `onclose` после
  `close()` + `connect()` — в браузере он асинхронный), до автомата не доходят. Раньше такой
  `onclose` ронял новое соединение в `disconnected` и заводил лишнюю попытку — второй сокет.
- **Один таймер паузы.** Он заводится при входе в `backoff` и снимается при любом выходе:
  `RETRY`, `CONNECT` (`wake()` или ручной `connect()`), `STOP`. Раньше `connect()` во время
  паузы открывал сокет, а старый таймер потом открывал ещё один (или бросал исключение).
- **Поздние события AUTH — `ignore`.** Таймер AUTH (`relay-auth.js`), сработавший после обрыва,
  или повторный `OK` раньше бросали «No transition defined» из таймера; теперь игнорируются, а
  повтор REQ после `AUTH_OK`/`AUTH_FAIL` идёт только если переход был.
- `connect()` на живом соединении по-прежнему бросает (F2) — `CONNECT` там `forbid`.
- Пауза — `computeBackoffDelay` (×1.7, ±30 %, потолок 30 с), сброс счётчика — после 5 с
  стабильной связи или `wake()`. Пульс (REQ `{limit:0}` раз в 25 с, сторож 10 с) — проверка,
  что сокет жив, а не замер задержки; периодических замеров задержки здесь нет.

Тесты: `tests/relay-connection-fsm.test.js` (таблица, фазы, найденные ошибки — поддельный
WebSocket с асинхронным `onclose` и поддельные таймеры), `tests/relay-pool.test.js` (прежнее
поведение пула).

### Связь с relay — `transport/machines/relay-link.js`

Сам пул (`core/transport/relay-pool.js`) переподключается сам, с паузами. Этот автомат — что это
значит для сеанса. Подробное состояние пула (`authenticating`, `subscribed`…) уходит наверх
(в `connState` и решения надзирателя) с каждым событием текущего пула.

```mermaid
stateDiagram-v2
	[*] --> disconnected
	disconnected --> connecting: ATTACH (новый пул)
	switching --> connecting: ATTACH
	connecting --> connected: POOL up
	connecting --> reconnecting: POOL disconnected
	connected --> reconnecting: POOL disconnected / connecting
	reconnecting --> connected: POOL up
	connecting --> switching: SWITCH
	connected --> switching: SWITCH
	reconnecting --> switching: SWITCH
	connected --> disconnected: STOP (выход)
	note right of switching
		STALE (событие пула, который уже не текущий)
		во всех состояниях — ignore
	end note
```

Ошибка 47c645f (позднее закрытие старого пула после смены relay сбивало состояние нового
сеанса) невозможна по устройству: событие нетекущего пула приходит как `STALE`, а `STALE` —
`ignore` во всех состояниях; это проверяют `check.js` и `tests/transport-machines.test.js`.

### Вход — `ui/signals/connect-session.js` (`LOGIN_MACHINE`)

```mermaid
stateDiagram-v2
	[*] --> locked
	locked --> logging_in: BEGIN
	logging_in --> ready: READY (последний шаг connect())
	logging_in --> login_interrupted: FAILED (connect() упал / прерван)
	login_interrupted --> logging_in: BEGIN (повтор)
	ready --> locked: RESET (teardown)
	logging_in --> locked: RESET
	login_interrupted --> locked: RESET
```

Решения в таблице:
- `login-interrupted` + `RESUME` («связь вернулась») или `LINK_UP` (пул снова на связи) —
  **продолжить вход** (`loginRetry.now()`).
- `ready` + `RESUME` — **быстрое возобновление**: разбудить пул, входа заново нет.
- `logging-in` + `RESUME` — разбудить пул, вход не перезапускать.
- `ready` + `LINK_UP` — ничего: подписки переживают обрыв, пул сам переподписывается.

Почему нет отдельных `unlocking` и `resuming`: разблокировка (пароль, ключи) живёт в
`auth.js` до транспорта — транспорт видит уже готовые ключи; «возобновление» — это решение по
событию `RESUME`, а не состояние, в котором что-то длится.

### Исходящая очередь — `transport/machines/outbox.js`

```mermaid
stateDiagram-v2
	[*] --> idle
	idle --> sending: DRAIN [связь и издатель] / LINK_UP [издатель]
	idle --> waiting_for_connection: DRAIN [нет связи]
	waiting_for_connection --> sending: LINK_UP / DRAIN [связь]
	sending --> idle: DONE (того же поколения)
	sending --> idle: STOP
	waiting_for_connection --> idle: STOP
```

Записи очереди лежат в IndexedDB (`core/store/outbox.js`: попытки, паузы, `MAX_ATTEMPTS`), автомат
решает только, когда их проталкивать. Без связи проход больше не запускается и не тратит
попытки (раньше таймер 30 с гонял его и при оборванной связи). Повторный `DRAIN` во время
прохода — `ignore` (как и раньше: `drain()` склеивал параллельные вызовы).

### Надзиратель — `transport/supervisor.js`

По каждому событию текущего пула:
- любое состояние → `connState` (экраны) и запись в журнал доставки;
- `disconnected` → висящие `publish` отклоняются сразу;
- `connected` → очередь: `LINK_UP`; вход: `LINK_UP` (прерванный — продолжить).

`transportStatus` — сводный статус из трёх автоматов: `offline`, `switching`, `connecting`,
`reconnecting`, `logging-in`, `login-interrupted`, `syncing`, `sending`, `online`. Экраны пока
читают `connState`/`synced`, как раньше; сводный статус и последние переходы всех трёх автоматов
попадают в «Скопировать отчёт» на экране диагностики (`getTransportMachines`).

## «Быстрая связь»: ребро голосовой сетки — `domain/rooms/adapters/mesh-supervisor.js`

У каждой пары участников в голосе своё ребро (свой звонковый runtime). Фаза ребра по-прежнему
считается из состояния runtime и времени (`edgePhase`); автомат `EDGE_MACHINE` решает, что с ней
делать на каждом тике `reconcile`.

```mermaid
stateDiagram-v2
	[*] --> opening
	opening --> live: TICK live (попытки = 0)
	opening --> broken: TICK broken
	live --> broken: TICK broken
	live --> recovering: TICK recovering
	recovering --> live: TICK live
	broken --> opening: TICK broken [пауза прошла] / пересоздать, попытка +1
	recovering --> opening: RETRY («повторить»)
	broken --> opening: RETRY
	opening --> closed: CLOSE (ушёл из голоса)
	live --> closed: CLOSE
	closed --> [*]
```

Что показать у участника — таблица `PEER_VOICE_VIEW` (`peerVoiceView`): `opening` и отказ
(`broken`/`recovering`) — «подключаемся…», отказ после 4 попыток (`BROKEN_BANNER_AFTER_ATTEMPTS`) —
«вас не слышно» и кнопка «повторить», `live` — ничего. Поведение держат 20 UI-тестов комнаты
(`tests/ui/quick-room.test.jsx`) и тесты сетки (`tests/mesh-supervisor.test.js`).

## Индикатор здоровья сервиса — `ui/components/service-health-state.js`

Панель «relay / Blossom / TURN» — у каждого сервиса свой экземпляр.

```mermaid
stateDiagram-v2
	[*] --> checking
	checking --> ok: OK / FAIL [сокет жив]
	checking --> bad: FAIL [2-й провал подряд]
	ok --> bad: FAIL [2-й провал подряд]
	bad --> ok: OK / FAIL [сокет жив]
	ok --> checking: PENDING
	bad --> checking: PENDING
```

Один провал оставляет прежний статус и просит перепроверку через 8 с. `BUSY` (идёт передача
или звонок) в `ok` — `ignore`: проба поверх живой передачи не запускается.

Relay (с 2026-10-22) — режим `manual`: сетевая проба только по просьбе экрана «Диагностика»
(открытие, «Замерить снова»); между замерами статус — по своему основному сокету, без сети.

## Загрузка файла — `domain/uploads/upload-machine.js` (`UPLOAD_MACHINE`)

Драйвер — `domain/uploads/resilient-upload.js`, экземпляр на каждый загружаемый файл.

```mermaid
stateDiagram-v2
	[*] --> queued
	queued --> sealing: START
	sealing --> uploading: SEALED
	sealing --> failed: FATAL
	uploading --> done: UPLOADED
	uploading --> waiting: TRANSIENT [попытки есть]
	uploading --> failed: TRANSIENT [попытки кончились] / FATAL
	waiting --> uploading: RETRY [есть сеть]
	queued --> cancelled: CANCEL
	sealing --> cancelled: CANCEL
	uploading --> cancelled: CANCEL
	waiting --> cancelled: CANCEL
```

Шифрование (`sealing`) — один раз; повтор после обрыва — только сетевая фаза, уже залитый блоб
содержимого не перезаливается. Паузы 2/4/8/15/30/30 с; `OFFLINE`/`ONLINE` в любом незавершённом
состоянии только отмечают наличие сети, без сети `RETRY` игнорируется (попытка не тратится).
Отказ сервера по существу (квота, размер, 4xx, 500) — сразу `failed`.

## Контакты — `domain/contacts/contact-fsm.js` + `contact-runtime.js`

Не таблица движка, а чистая функция `reduce(peerState, event)` и `reconcileList` (списки kind 3 / kind 10000) плюс императивная оболочка `contact-runtime.js`. Правила, которые нельзя ломать:

- **`resolvedAt` у `*_PENDING`.** Приход запроса (`REMOTE_REQUEST`) из `NONE` и `REJECTED_BY_ME` записывает `resolvedAt = max(прежний, createdAt запроса)`. Иначе более старое событие (3005/3014 или старый список контактов) «сбрасывало» входящую заявку: в журнале 3001 есть, а «Входящие» пусты.
- **Удаление по списку только строго старше:** `reconcileList` убирает контакт, лишь если `resolvedAt < createdAt` списка. Равенство секунд ничего не удаляет.
- **Команды выполняются сначала локально, потом в сеть.** `publishOrEnqueue` ждёт публикацию не дольше `PUBLISH_TIMEOUT_MS` (20 с), иначе кладёт событие в исходящую очередь и возвращает `{sent, queued, reason}`.
- **`dispatch` сериализован** цепочкой промисов: два «Принять» подряд не публикуют kind 3 одновременно (второй список всегда содержит обоих и имеет больший `created_at`). `lastListAppliedAt` по виду списка отбрасывает более старый список.
- **Тихих потерь нет:** если что-то ушло в очередь, вызывается `onOutbox` → тост «Отправим, когда появится связь» и строка в «Диагностике» (`contact-diagnostics.js`, раздел «# контакты»; ключи обрезаны до 8 символов, приветствия не пишутся).

## Журнал состояний — `core/diag/state-journal.js`

Общая лента переходов всех автоматов для вкладки «Журнал состояний» экрана диагностики и для
«Скопировать отчёт». Кольцевой буфер в памяти (`JOURNAL_MAX` = 300), живёт до перезагрузки,
сети не трогает. Пишутся только смены состояния (from ≠ to).

| Источник | Кто пишет | Подробности |
|---|---|---|
| `relay` | `relayLink` (`onTransition: journalTransitions("relay")`) | при «→ reconnecting» — код последнего закрытия сокета (`getMembers()[i].lastClose`) |
| `login` | `connectSession.machine` | событие (BEGIN / READY / FAILED / RESUME …); у FAILED — причина `loginFailureReason`: `kind` timeout / network / error / unfinished и короткий текст ошибки (только в отчёте) |
| `outbox` | `outbox` | событие |
| `status` | эффект над `transportStatus` в supervisor.js | «sending» пишется как «online» (`journalStatus`): отправку очереди пишет `outbox`, пары «на связи → на связи» нет |
| `health` | общий владелец проверок `ui/signals/service-health.js` (`startHealthRunner`, `commit`); пробы берёт приложение на весь сеанс (`acquireServiceHealth`, счётчик владельцев — без дублей), панель и плитка «Сервисы» только читают сигнал `serviceHealth` | subject: relay / blossom / turn, `ms` ответа |
| `quick` | ребро `EDGE_MACHINE` в mesh-supervisor.js (`edgeJournal`) | subject: pubkey собеседника, номер попытки; смена вида у участника (`PEER_VOICE_VIEW`: quiet / connecting / lost) — запись с событием `VIEW` |

Подписи состояний и простые объяснения собирает `ui/screens/diagnostics-journal-format.js`
(ключи `diagnostics.journal.*` во всех 12 языках). Новое состояние в таблице автомата требует
подписи в словаре — это проверяет `tests/state-journal.test.js`.

На вкладке «Обзор» плитки «Связь» и «Сервисы» открывают журнал сразу с фильтром `status` и
`health` соответственно.
