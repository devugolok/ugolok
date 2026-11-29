# deploy/island — боевой остров ugolok.tech

_Актуально на 2026-09-05, описывает выкладку через `scripts/deploy-env.sh` (ветки dev/prod)._

Снимок стека, который крутится на VPS. Не `deploy/compose.yml` (скелет) и не `agent/compose/` (инсталлятор своего инстанса).

| Где в git | Где на VPS |
|---|---|
| `deploy/caddy/{Caddyfile,test.caddy,prod.caddy}` | `/etc/caddy/Caddyfile` + `/etc/caddy/sites/*.caddy` (Caddy на хосте, `scripts/apply-caddy.sh`) |
| остальные файлы этой папки (`deploy/island/`) | `/opt/ugolok/island/` |
| `coturn.conf.example` | `/opt/ugolok/island/coturn.conf` — пароль **не** в git |

`deploy/island/Caddyfile` — не используется, оставлен как указатель на `deploy/caddy/` (переехало ещё до этого README).

Caddy на хосте. Relay и Blossom слушают только localhost. coturn — `network_mode: host`.

## Секрет TURN

`coturn.conf.example` копируется в `coturn.conf`; вместо статического пароля одного пользователя (`lt-cred-mech`) — `use-auth-secret` + `static-auth-secret=…` (TURN REST API, RFC-style временные креды). Файл **chmod 644**: образ `coturn/coturn` запускается как `nobody` и иначе молча стартует без конфига (no-auth, порты вне UFW).

Тот же секрет — в `TURN_STATIC_AUTH_SECRET` у `turncreds-server` (см. ниже): один статический секрет на стороне сервера, клиент никогда его не видит — получает только временные HMAC-креды с TTL.

**Порядок переключения** (см. `PROCESS-DOCS/VPS/TZ-cicd-hardening.md`, этап 6.7) — менять `coturn.conf` на боевом только ПОСЛЕ того, как клиент уже умеет запрашивать временные креды, иначе звонки на проде ломаются между шагами.

`deploy/island/coturn.conf` в `.gitignore`.

## turncreds-server

Публичный (без токена) HTTP-сервис выдачи временных TURN-кредов — `agent/cmd/turncreds-server/` (Go, переиспользует `agent/internal/turncreds.Mint`). Слушает `127.0.0.1:8090`, наружу не торчит — Caddy проксирует `/api/turn-credentials` (`deploy/caddy/{test,prod}.caddy`).

Секрет — `TURN_STATIC_AUTH_SECRET`, тот же, что `static-auth-secret` в `coturn.conf`, через `env_file` (в `.gitignore`, не в git). Контракт и CORS/rate-limit — в самом `agent/cmd/turncreds-server/main.go`.

## Push (Э-PUSH)

ТЗ: `PROCESS-DOCS/NATIVE-APPS/TZ-PUSH-ANDROID.md`. Два новых сервиса, `ntfy` (доставка, self-hosted) и `push-bridge-server` (`agent/cmd/push-bridge-server/`, сопоставляет события пути записи relay с регистрациями и публикует в ntfy). Живут на `relay.ugolok.tech/push/*` (Caddy) — `/push/register` идёт на мост, всё остальное под `/push/` (топики) — на ntfy с срезанным префиксом. На боевом `island` — всегда; на `island-test` (notify-webhook, решение 10) — политика записи и push-forward ставятся каждым деплоем, а `ntfy` и `push-bridge-server` живут в compose-профиле `push` и поднимаются, только если оператор вручную положил на VPS `deploy/island-test/.env` с `COMPOSE_PROFILES=push` (порты 127.0.0.1:2587 / 127.0.0.1:8093, данные `/var/lib/ugolok/test/{ntfy,push-bridge}`, `relay.test.ugolok.tech/push/*` в test.caddy). Секреты тестового моста — свои, не боевые.

**Перед первым `docker compose up` после этой правки — три файла ДОЛЖНЫ существовать (compose падает при старте без них, как и сейчас с `turncreds.env`):**

1. `deploy/island/push-bridge-plugin.env` (из `.example`) — `PUSH_BRIDGE_INTERNAL_TOKEN` сгенерировать (`openssl rand -hex 32`).
2. `deploy/island/push-bridge.env` (из `.example`) — `PUSH_INTERNAL_TOKEN` — **тот же самый** hex, что в шаге 1 (общий секрет плагин↔мост, тот же принцип, что `TURN_STATIC_AUTH_SECRET`). `PUSH_NTFY_TOKEN` заполняется на шаге ниже.
3. Первый запуск: `docker compose up -d ntfy`, затем once:
   ```
   docker compose exec ntfy ntfy user add --role=admin push-bridge
   docker compose exec ntfy ntfy token add push-bridge
   docker compose exec ntfy ntfy access push-bridge '*' write-only
   ```
   Токен из вывода `ntfy token add` — в `PUSH_NTFY_TOKEN` (`push-bridge.env`). Дальше `docker compose up -d`.

Без этих трёх шагов `push-bridge-server` не стартует (явные `log.Fatal` на пустые секреты, `agent/cmd/push-bridge-server/main.go`) — но это НЕ ломает остальной остров: `env_file` с пустыми/незаполненными значениями у `relay` (шаг 1) — валиден для docker compose, `push-forward.mjs` в этом случае просто ничего не пересылает (ИП6).

Живой прогон П0 (черновая проверка выживания на реальном Android) — `PROCESS-DOCS/NATIVE/PUSH-E0-REPORT.md`. Врезка в путь записи — `server/strfry/push-forward.mjs` (вызывается из `whitelist-plugin.mjs`, см. комментарий там же про П0.3(Б)).

### Канал «вебхук» (notify-webhook)

ТЗ: `PROCESS-DOCS/notify-webhook/spec.md`. Тот же `push-bridge-server`: короткий подписанный POST «что-то пришло» на адрес владельца — без текста и без отправителя. Маршруты `/push/webhook` и `/push/webhook/test` (Caddy: `handle /push/webhook*` → мост, выше `handle_path /push/*`).

**Выключено по умолчанию.** Включение — только в `push-bridge.env` на VPS (не в git), вручную, ввод секретов — скрытым вводом (`read -s`), не в истории shell:

1. `PUSH_WEBHOOK_KEY` — `openssl rand -hex 32`, сразу в файл, не печатать. Ключ шифрует адреса/секреты/self-ключи в `push.db`; потерян — вебхуки заводятся заново.
2. `PUSH_WEBHOOK_ENABLED=1`, `PUSH_WHITELIST_PATH=/app/policy-conf/whitelist.json` (решение 6 — только writers), при необходимости `PUSH_WEBHOOK_DENY_HOSTS` (по умолчанию запрещён весь `*.ugolok.tech`). `PUSH_CORS_ORIGINS` только добавляет origin'ы. Сайт, `https://localhost` (оболочка Android) и адреса Tauri остаются, даже если в переменной один сайт.
3. `docker compose up -d push-bridge-server`. Проверка: `curl -s -o /dev/null -w '%{http_code}' -X GET https://relay.ugolok.tech/push/webhook` → `401` (маршрут есть, нужна подпись); `404` — рубильник не сработал.

Аварийное выключение: убрать `PUSH_WEBHOOK_ENABLED` (или `=0`) и `docker compose up -d push-bridge-server` — маршруты пропадают, доставки и повторы останавливаются, записи в БД остаются (включить обратно — без перерегистрации).

ntfy для вебхуков не нужен: мост стартует и без `PUSH_NTFY_*`, если включены вебхуки.

## Как выкатывать правку

1. Менять файлы здесь, в репозитории (`deploy/island/`, `deploy/caddy/`).
2. Коммит в `dev`, push на `origin` (`git.ugolok.tech`) — сразу выкладка на `test.ugolok.tech` (`deploy-test.yml` → `scripts/deploy-env.sh test`), проверить там.
3. Если ок: `main` (ff-only merge из `dev`), затем ручной `prod` (ff-only merge из `main`), push — `deploy-prod.yml` → `scripts/deploy-env.sh prod` на живой `ugolok.tech`.

Всё остальное делает `deploy-env.sh` сам, без ручных шагов на VPS:

- собирает клиент (контейнер `node:22-bookworm`, `BUILD_DEFAULT_*` из окружения джобы) и кладёт `dist/` в `/var/www/ugolok` (или `/var/www/ugolok-test`) через rsync;
- копирует `deploy/island/` (или `deploy/island-test/`) в `/opt/ugolok/island` (`/opt/ugolok/island-test`) — кроме `coturn.conf` (боевой секрет не трогается) — и делает `docker compose up -d`;
- накатывает `deploy/caddy/{test,prod}.caddy` через `scripts/apply-caddy.sh` (режим `site` для test — трогает только один site-файл, `full` только для prod) и `systemctl reload caddy`.

Не править конфиги «на живую» на сервере в обход git — `deploy-env.sh` перезапишет ручную правку следующим же деплоем.

## Blossom: байты на диск

С TZ-ORIGIN-MEDIA блобы лежат в `/var/lib/ugolok/blossom/blobs/{hh}/{hash}`
(тот же volume, что sqlite). GET/HEAD больше не поднимают колонку `blob` в RAM.

Миграция старых баз (колонка ещё заполнена): dual-read в том же бинаре
(нет файла → прочитать колонку одного ряда, записать файл, отдать). Полный
проход:

```
# в контейнере / на хосте с тем же db_path и blobs_dir
cd /opt/ugolok/island/blossom-src   # или server/blossom
go run ./cmd/migrate-blobs -config /opt/ugolok/island/blossom-config.yml
```

Стоп контейнера не обязателен при dual-read. `--drop-blob-column` + VACUUM —
только после нуля failed/orphan, окно обслуживания. `mem_limit: 512m` не снижать
в этом проходе.

Caddy (`deploy/caddy/{prod,test}.caddy`) отдаёт существующий `/{64hex}` через
`file_server` с хоста; нет файла — fallback `reverse_proxy` на Go.

## Обслуживание

Build-кэш и неиспользуемые образы Docker растут с каждым `docker compose up -d --build` (сборка `turncreds-server`/relay/blossom на каждый деплой) — раз в месяц освобождать место. Разовая команда: `docker system prune -f && docker builder prune -f`. Или таймер (`deploy/island/systemd/docker-prune.{service,timer}`) — установить один раз:

```
sudo cp deploy/island/systemd/docker-prune.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now docker-prune.timer
```

## Ветки и выкладка

| Ветка | Когда | Куда |
|---|---|---|
| `dev` | каждый push | `test.ugolok.tech` (`scripts/deploy-env.sh test`) |
| `main` | merge из `dev` после проверки | никуда само |
| `prod` | ручной merge `main` → `prod` | `ugolok.tech` (`scripts/deploy-env.sh prod`) |

Caddy: `deploy/caddy/`. Тестовый остров (отдельные relay/Blossom): `deploy/island-test/`. TURN общий.

## Эксплуатация: политика записи, бэкап, проверка, сторож (AUDIT-EGOROD)

Аудит `AUDIT-EGOROD-REPORT.md` нашёл, что боевой остров принимал запись и загрузки от любого ключа без лимитов, выкладывался без копии данных и без проверки здоровья. Что теперь есть:

**Политика записи relay** (`server/strfry/write-policy.mjs`, `rate-limit.mjs`, плагин strfry). Код монтируется в контейнер из `/opt/ugolok/island/policy` (деплой синхронизирует), файлы оператора — из `/opt/ugolok/island/policy-conf` (деплой их **не** трогает, создаёт только при отсутствии):

| Файл | Что |
|---|---|
| `whitelist.json` | `["*"]` — писать может любой ключ; конкретный список pubkey — только они |
| `policy.json` | `{"mode":"open"}` или `{"mode":"readonly"}` (рубильник, действует на следующее событие без перезапуска); `limits`: `perPubkeyPerMinute` (300), `perIpPerMinute` (1500), `newPubkeysPerIpPerHour` (60) |
| `policy.lock` | маркер сторожа диска: файл есть — запись закрыта; удалять командой `island-watchdog.sh --release` |
| `peers.json` | зеркало (GATEWAY-TZ-1), по умолчанию пуст |

Значения лимитов рассчитаны на звонки (десятки сигнальных событий за раз) и мобильный CGNAT (много честных пользователей за одним IP). Раз в 5 минут плагин пишет в журнал контейнера строку `[policy-stats] {...}` — всплеск `newPubkeys`/`limited*` означает атаку.

**Blossom** (upstream не умеет квот на ключ): защита — потолок размера файла и сторож диска ниже. Полноценная квота на ключ потребует патча форка.

**Бэкап** — `scripts/island-backup.sh` (события relay `strfry export`, sqlite Blossom, blob'ы hardlink-инкрементом; ротация; отказ при нехватке места). Запускается перед каждой prod-выкладкой и по таймеру. Локальный снимок не защищает от гибели диска — задайте `BACKUP_REMOTE` или вынесите `BACKUP_DIR` на другой том. Восстановление — `scripts/island-restore.md`; **проверьте его до аварии**.

**Выкладка** (`scripts/deploy-env.sh`, prod): бэкап → снимок прежнего PWA, конфигов и образов (`:prev`) → `up` → `scripts/island-health.sh` (NIP-11 relay, плагин политики отвечает, Blossom `/stats`, `/turn-credentials`) → при провале откат кода и `exit 1`. Данные автоматически не откатываются. `UGOLK_BACKUP_REQUIRED=1` делает провал бэкапа фатальным для выкладки.

**Сторож** — `scripts/island-watchdog.sh` по таймеру: пишет в `/var/lib/ugolok/watchdog/watchdog.log` строку с заполнением диска и размерами relay/blossom (тренд роста), при диске ≥ 92% сам закрывает запись relay (`policy.lock`) и загрузки Blossom (`UPLOAD → DENY`). Чтение продолжает работать. Снять: `island-watchdog.sh --release`.

Одноразовая установка таймеров (root на VPS):

```bash
# юниты работают от пользователя ugolok (он же раннер деплоя, группа docker): один и
# тот же каталог бэкапов и состояния доступен и таймеру, и deploy-env.sh
apt-get install -y sqlite3            # согласованная копия sqlite Blossom (.backup)
install -d -o ugolok -g ugolok -m 700 /var/backups/ugolok /var/lib/ugolok/watchdog /var/lib/ugolok/deploy
install -m 755 scripts/island-{backup,health,watchdog}.sh /opt/ugolok/bin/
cp deploy/island/systemd/ugolok-{watchdog,backup}.{service,timer} /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now ugolok-watchdog.timer ugolok-backup.timer
```

Скрипты деплой кладёт в `/opt/ugolok/bin/` (если каталог доступен на запись).

**Пакеты для экрана «Скачать»** — `scripts/sync-downloads.sh` раз в 10 минут (cron пользователя `ugolok`) берёт последний опубликованный релиз из базы Forgejo (только чтение, без токена) и кладёт APK/exe/dmg/AppImage/deb с версией в имени в `/var/www/ugolok/dl/` вместе с `latest.json`; Caddy отдаёт их как `https://ugolok.tech/dl/…` (и `test.ugolok.tech/dl/…` — тот же каталог). Релизы Forgejo закрыты для анонимов, поэтому прямые ссылки туда посетителям не годятся. `deploy-env.sh` исключает `/dl/` из `rsync --delete`, саму копию скрипта в `/opt/ugolok/bin/` обновляет при каждой выкладке. Установка — без root, один раз от `ugolok`:

```bash
mkdir -p /var/www/ugolok/dl
( crontab -l 2>/dev/null; echo '*/10 * * * * /opt/ugolok/bin/sync-downloads.sh 2>&1 | logger -t ugolok-sync-downloads' ) | crontab -
/opt/ugolok/bin/sync-downloads.sh   # первый прогон сразу; журнал потом — journalctl -t ugolok-sync-downloads
```

**Чужие inbox-relay получателей.** Клиент больше не открывает WebSocket на relay из `kind:10050` получателя (иначе получатель, даже незнакомец, узнавал IP каждого, кто ему пишет). Событие уходит только на relay самого пользователя; между инстансами доставка — задача шлюза (GATEWAY-TZ-1). Мульти-инстансное развёртывание без шлюза может разрешить старое поведение флагом `"allowForeignInboxRelays": true` в `config.json` — тогда только `wss`, имена хостов (не IP-литералы и не частные сети), не более трёх.
