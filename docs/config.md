# Runtime-конфиг инстанса

_Актуально на 2026-10-27, описывает config.json и приоритет источников эндпоинтов (dev/test/prod)._

`config.json` — не секрет. Это эндпоинты конкретного острова (relay, Blossom, ICE), чтобы **не пересобирать** `index.html` под каждый IP.

Загрузчик — `src/domain/settings/runtime-config.js` (этап 4A, TZ-cicd-hardening): `fetch('./config.json', {cache:'no-store'})` с таймаутом 3с, любая ошибка (сеть, 404, битый JSON, таймаут) → `{}`, приложение откатывается на build-time дефолт и не виснет. Загрузка дожидается в `src/ui/signals/transport/login-sequence.js` (`connect()`) до первого обращения к `readBootstrapEndpoints()` — если по какой-то причине это архитектурно невозможно в конкретном месте вызова, старт идёт с build-дефолтов с последующим переключением (сейчас такого места нет — `connect()` асинхронна и ждёт).

## Приоритет слоёв (от сильного к слабому)

1. **Явные настройки пользователя** в UI и `localStorage` ключ `ugolok.bootstrapEndpoints.v1` (`src/domain/settings/bootstrap-endpoints.js`).
2. **`config.json`** с origin инстанса, реально читается клиентом (`runtime-config.js`, `getRuntimeConfig()`) — вплетён в `buildTimeDefaults()` внутри `bootstrap-endpoints.js`, единственное место сборки дефолтов.
3. **Build-time `__BUILD_DEFAULT_*`** из `vite.config.js` через `src/config.js` — фолбэк, если `config.json` недоступен или пуст.

Дефолты Vite сегодня: relay `ws://127.0.0.1:7777`, Blossom `http://127.0.0.1:8080`, ICE localhost TURN `ugolok` / `ugolok-dev` + Google STUN fallback.

Запасной оффлайн-путь сборки (не отменяет `config.json`):

- `BUILD_DEFAULT_RELAYS`
- `BUILD_DEFAULT_BLOSSOM_SERVERS`
- `BUILD_DEFAULT_ICE_SERVERS`
- `BUILD_BOOTSTRAP_RELAYS`
- `BUILD_ADMIN_PUBKEY` — hex-pubkey того, кто поставил этот Уголок (см. ниже)

## Администратор острова (`adminPubkey`)

Необязательное поле `config.json`: публичный ключ человека, который поставил Уголок на этот VPS (64 hex-символа, не секрет). Тот же ключ можно передать при сборке как `BUILD_ADMIN_PUBKEY` — клиент берёт поле конфига, а если его нет, константу сборки.

Пока оба пустые, канал «Уголок: проблемы и решения» не создаётся, пункт меню остаётся заглушкой. Когда ключ задан, клиент этого человека при входе создаёт обычный канал и рассылает доступ тем, у кого на реле острова есть профиль. Следующий вход догоняет тех, кто появился, пока администратора не было. В официальную сборку ключ попадает только если при выкладке задан `BUILD_ADMIN_PUBKEY`; сам `config.json` из-за этого не меняется, подписанный конфиг остаётся тем же.

На своём VPS `install-ugolok.sh` (и `agent/install.sh`, это тот же установщик) спрашивает этот pubkey (или берёт `--admin-pubkey` / `ADMIN_PUBKEY`) и записывает поле `adminPubkey` в `agent/state/instance-config.json`. Каталог `state/` в git не входит. Приватный ключ скрипт не спрашивает. В конце он говорит, что канал появится, когда этот человек войдёт. Официальные `deploy/config.*.json` из-за этого не меняются.

## Запасные адреса relay (`relayCandidates`)

Необязательное поле `config.json` (и `payload.config` подписанного файла):

```json
"relayCandidates": { "wss://relay.ugolok.tech": ["wss://relay.ugolok.tech:8443"] }
```

Ключ — **канонический** адрес relay (тот, что в `relays`); значение — запасные адреса **того же** relay (обратные прокси на один и тот же strfry). Клиент (`src/core/transport/endpoint-candidates.js`, `relay-pool.js`) за один цикл соединения пробует кандидатов по очереди: при ≥2 кандидатах таймаут рукопожатия 6 с и проверка первого кадра; рабочий адрес запоминается в `localStorage` (`ugolok.endpointHealth.v1`, живёт 24 ч), упавший получает паузу (растёт до 30 мин). Нет списка — поведение прежнее. NIP-42 AUTH и всё остальное по-прежнему работает на каноническом адресе (меняется только адрес `new WebSocket()`), в диагностике «Подключение» запасной маршрут помечен.

Только `wss://` (или `ws://` для loopback/dev). Первый запасной адрес — порт 8443 на **текущем** сервере: примеры Caddy лежат в `deploy/caddy/relay-backup-port.caddy.example` (там же шаги включения). Примеры **не применяются** автоматически (`scripts/apply-caddy.sh` ставит только `test.caddy`/`prod.caddy`). Включает владелец вручную на VPS, потом добавляет адрес в `relayCandidates` в `deploy/config.prod.json` и переподписывает конфиг.

## Подписанный конфиг (`config.signed.json`)

Зачем: если кто-то подменит `config.json` по пути (или сервер скомпрометирован), клиент не должен слепо идти по чужим адресам. Подписанный файл можно безопасно раздавать с любого зеркала — доверие даёт подпись, а не адрес.

### Формат

```json
{ "v": 1, "payload": "<base64url(UTF-8 JSON)>", "sigs": [ { "kid": "714a6a8d", "alg": "Ed25519", "sig": "<base64url>" } ] }
```

Подпись — Ed25519 над байтами `"ugolok-config-v1\n" + payloadBytes`. `kid = hex(sha256(pub))[0..8]`. `payload`:

| поле | смысл |
|---|---|
| `format` | 1 |
| `audience` | для какого сайта (`ugolok.tech`, `test.ugolok.tech`); чужая аудитория отвергается |
| `seq` | растущий номер версии; клиент помнит максимальный виденный и **не принимает меньше** (откат) |
| `issuedAt`, `expiresAt` | Unix-секунды; TTL 60 дней, ещё 30 дней «льгота» (`stale`, принимается с пометкой) |
| `config` | обычный `config.json` (то, что раньше лежало плоским файлом) |
| `configMirrors` | дополнительные адреса `config.signed.json` (только https) |
| `revokedKids` | отозванные ключи; отзыв принимается только с подписью **другого** (backup) ключа |

Код: проверка — `src/domain/settings/signed-config.js` (WebCrypto Ed25519, при исключении — `@noble/curves`; ответ `false` от WebCrypto окончателен), вшитые ключи — `src/domain/settings/config-keys.js` из `deploy/config-keys.json`, кэш последнего хорошего — `config-cache.js` (`localStorage`, свежий 6 ч), загрузка — `config-fetch.js` (hedged) и `config-load.js`.

Причины отказа (`diagnostics → «Конфигурация» → «Попытки»`): `bad-format`, `bad-sig`, `no-key`, `audience`, `too-new`, `rollback`, `expired`.

### Как клиент берёт файл

1. Свежий кэш (≤ 6 ч): применяется сразу, обновление идёт в фоне (один обход сети за раз), новая версия вступает при следующем запуске.
2. Иначе: свой origin (`./config.signed.json`) → если не ответил за 1,5 с или упал — зеркала (`mirrors` сборки, `configMirrors` из кэша). Побеждает первый **валидный**; ещё 300 мс ждём версию с большим `seq`. Лимит 64 КБ, только https (http — loopback), `cache: no-store`, `credentials: omit`, общий таймаут 4 с.
3. Всё мертво: последняя хорошая копия (статус «Не удалось обновить, используется сохранённая копия»); копии нет — в переходном режиме обычный `config.json`.
4. Просрочено больше 30 дней / подпись неверна / чужая аудитория — файл отвергается так же, как «нет файла».
5. Нативные оболочки (Android/iOS/desktop): своего origin нет. Используется лучший из кэша и **вшитого семени** `deploy/config.native-prod.signed.json` (TTL 365 дней), живое обновление — по `nativeMirrors` в фоне.

Часы устройства не доверенные: «верхняя отметка времени» (`timeHigh`) растёт по заголовкам `Date` и по виденным `issuedAt`, обратно не идёт — перевод часов назад не воскрешает просроченный файл.

Service worker файлы `config.json`/`config.signed.json` **не кэширует** (всегда сеть, `service-worker.js` (см. `tests/service-worker-config-bypass.test.js`)).

### Режимы

| `CONFIG_SIGNED_MODE` (при сборке) | поведение |
|---|---|
| не задан / `transitional` (по умолчанию) | подписанный файл предпочитается; нет подписанного файла → обычный `config.json` |
| `strict` | плоский `config.json` игнорируется; без годного подписанного — только кэш/семя |

План: 1–2 релиза переходного режима, потом `CONFIG_SIGNED_MODE=strict`. Пока в `deploy/config-keys.json` стоят заглушки (`"placeholder": true`), подписанный слой полностью выключен и всё работает, как раньше.

### Ключи и подписание (делает ВЛАДЕЛЕЦ, на своём Mac)

Приватные ключи в репозиторий и на сервер не попадают (`scripts/check-config-signed.sh` в CI это проверяет). Два ключа: `primary` (подписывает повседневно, лежит в менеджере паролей/на Mac) и `backup` (офлайн: флешка/бумага; нужен только для отзыва primary). Нужна парольная фраза — передаётся через переменную окружения, не в аргументах.

```bash
# 1. Один раз: ключи (приватные — в каталог ВНЕ репозитория, права 0600; публичные регистрируются в deploy/config-keys.json)
export UGOLOK_KEY_PASS='…'
node scripts/sign-config.mjs keygen --name primary --out ~/ugolok-keys --register deploy/config-keys.json --passphrase-env UGOLOK_KEY_PASS
node scripts/sign-config.mjs keygen --name backup  --out ~/ugolok-keys --register deploy/config-keys.json --passphrase-env UGOLOK_KEY_PASS
# файл backup-ключа (ugolok-config-backup.key.pem) унести на офлайн-носитель и удалить с Mac; deploy/config-keys.json закоммитить

# 2. Подписать (повторять не реже раза в 45 дней; TTL 60 дней)
node scripts/sign-config.mjs sign --key ~/ugolok-keys/ugolok-config-primary.key.pem --in deploy/config.prod.json \
  --audience ugolok.tech --out deploy/config.prod.signed.json --passphrase-env UGOLOK_KEY_PASS
node scripts/sign-config.mjs sign --key ~/ugolok-keys/ugolok-config-primary.key.pem --in deploy/config.test.json \
  --audience test.ugolok.tech --out deploy/config.test.signed.json --passphrase-env UGOLOK_KEY_PASS
# семя для нативных сборок — на год
node scripts/sign-config.mjs sign --key ~/ugolok-keys/ugolok-config-primary.key.pem --in deploy/config.native-prod.json \
  --audience ugolok.tech --ttl 365d --out deploy/config.native-prod.signed.json --passphrase-env UGOLOK_KEY_PASS

# 3. Проверить (тем же клиентским кодом) и закоммитить
node scripts/sign-config.mjs verify deploy/config.prod.signed.json --audience ugolok.tech --match deploy/config.prod.json
node scripts/sign-config.mjs show deploy/config.prod.signed.json
```

`seq` при повторной подписи растёт автоматически от предыдущего файла в `--out` (или задаётся `--prev FILE` / `--seq N`). Файл `deploy/config.<env>.json` — шаблон: `deploy/config.prod.json` / `config.test.json` / `config.native-prod.json`; `scripts/deploy-env.sh` собирает из него ту же `dist/config.json`, что и раньше, и проверяет, что подписанный файл **совпадает** с собранным (`verify --match`).

Файлы выкладывает `scripts/deploy-env.sh`: если есть `deploy/config.<env>.signed.json`, он проверяется (подпись, audience, срок, совпадение) и копируется в `dist/config.signed.json`. `CONFIG_SIGNED=required` — деплой падает без годного файла; по умолчанию `optional` — предупреждение и выкладка только `config.json`. Нет подписанного файла — поведение деплоя не меняется.

### Ротация, отзыв, потеря ключей

- **Плановая замена primary**: `keygen --name primary2 …` (новое имя — файл ключа не перезаписывается), зарегистрировать (публичный ключ добавляется в `deploy/config-keys.json`), выпустить релиз клиента с обоими ключами, подписывать новым; старый убрать через релиз-другой.
- **Primary скомпрометирован**: подписать **backup**-ключом файл с `--revoke <kid primary>` и новым `seq`; клиенты, получившие его, перестают доверять primary. Затем выпустить клиент с новым primary.
- **Потерян backup**: ничего не ломается, но отозвать primary станет нечем — выпустить релиз клиента с новым backup-ключом (`keygen`, `--register`).
- **Потерян primary (backup цел)**: релиз клиента с новым primary; до выхода релиза подписывать backup-ключом.
- **Просрочили перевыпуск**: до 30 дней после `expiresAt` клиенты работают с пометкой; дальше файл отвергается и клиент держится за свою последнюю копию / `config.json` (переходный режим).

`check-config-signed.sh` (в `ci-check.sh`) падает, если закоммитили приватный ключ или подписанный файл истекает меньше чем через 3 суток, и предупреждает за 14.

### Зеркала файла

Адреса `config.signed.json` вне своего origin (подпись всё равно проверяется): `deploy/config-keys.json` → `mirrors` (веб-сборка, сейчас пусто) и `nativeMirrors` (нативные оболочки; первый — «домашний» `https://ugolok.tech/config.signed.json`, опрашивается сразу), `BUILD_CONFIG_MIRRORS` (список через запятую) переопределяет при сборке, плюс `configMirrors` внутри подписанного payload. Зеркало на GitHub Raw в первый проход **не включено** (пришлось бы расширять `scripts/check-dist-hosts.sh`).

Заголовки для `config.signed.json` (короткий кэш, CORS для зеркал): `deploy/caddy/config-signed.caddy.example` — тоже пример, не применяется автоматически.

Переменные сборки: `BUILD_CONFIG_KEYS` (JSON-массив ключей вместо файла), `BUILD_CONFIG_MIRRORS`, `BUILD_CONFIG_AUDIENCE` (по умолчанию `location.hostname`, у нативных — `ugolok.tech`), `CONFIG_SIGNED_MODE`.

### Проверка в диагностике и тесты

Экран «Диагностика» → блок «Конфигурация»: источник (этот сайт / зеркало / сохранённая копия / вшитое), версия, даты, ключ, кнопка «Обновить конфигурацию»; строка `config:` попадает в «Скопировать отчёт». Тесты: `tests/signed-config.test.js`, `config-fetch`, `config-cache`, `runtime-config-signed`, `sign-config-cli`, `deploy-config`, `endpoint-candidates`, `relay-pool-failover`, `tests/ui/config-source.test.jsx`, e2e с отказами — `tests/e2e/failover.test.mjs` (порт закрыт, чёрная дыра) и `tests/e2e/signed-config.test.mjs` (подмена, чужой ключ/аудитория, просрочка, откат seq, обе точки мертвы, WebCrypto без Ed25519, строгий режим).

## TURN-креды (этап 6, TZ-cicd-hardening)

Официальный сайт (`ugolok.tech`/`test.ugolok.tech`) **не** зашивает пароль TURN в сборку. `config.json.turnCredentialsUrl` (сейчас `/api/turn-credentials`, тот же origin) — эндпоинт временных кредов, `agent/cmd/turncreds-server` на VPS. Клиент: `src/domain/settings/bootstrap-endpoints.js`'s `fetchTurnCredentials(url)` + `resolveCallIceServers()` — вызывается перед КАЖДЫМ новым `RTCPeerConnection` (`media-controller.js`), креды кэшируются в памяти до `expiry-60с`.

Если `turnCredentialsUrl` не задан (self-host/LAN, `deploy/config.example.json`) — прежнее поведение, статические креды из `config.json`/build-time дефолта, без изменений.

Если эндпоинт недоступен (сеть, таймаут 3с, сервис лежит) — фолбэк на STUN-only (TURN-записи остаются в списке ICE-серверов, но без `username`/`credential` — браузер их просто не сможет использовать для релея). Запись в диагностику: «TURN: креды недоступны, только STUN». Звонок в одной сети (host/srflx-кандидаты) при этом всё ещё пройдёт; через симметричный NAT — нет, это ожидаемая деградация, не баг.

## Push-мост (Э-PUSH, П1.3)

`config.json.pushBridge` — необязательное поле, базовый внешний URL push-моста (`deploy/island/push-bridge.env.example`: `PUSH_PUBLIC_TOPIC_PREFIX`/`PUSH_REGISTER_URL` без хвоста `/register`), например `https://relay.ugolok.tech/push`. Парсится и пропускается как строка без интерпретации (`runtime-config.js`, тот же приём, что `turnCredentialsUrl`) — потребитель (платформенный адаптер `push`, ТЗ П3.1) появится позже. Поля нет — функция push недоступна в интерфейсе, без ошибок и деградации остального (ИП6 из `TZ-PUSH-ANDROID.md`).

## Секреты

TURN credential в `deploy/config.example.json` — **только dev** (`ugolok` / `ugolok-dev`), это self-host/LAN путь, не официальный сайт (см. выше).
Боевой секрет TURN (`TURN_STATIC_AUTH_SECRET` у `turncreds-server`, `static-auth-secret` у coturn) в git не класть: `deploy/island/turncreds.env` и `deploy/island/coturn.conf` — оба в `.gitignore`, только на VPS.

Не коммитить: `deploy/.env`, приватные ключи, `*.asc` с секретом.

Пример: `deploy/config.example.json`, `deploy/island/turncreds.env.example`.
