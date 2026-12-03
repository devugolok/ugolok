# deploy/ — каркас будущего VPS-стека

Рядом с двумя уже существующими путями, **не вместо** них:

| Путь | Роль сейчас |
|---|---|
| `server/*/setup.sh` + `run.sh` | главный LAN-путь на Mini |
| `agent/compose/` | Docker-бандл своего инстанса (инсталлятор) |
| `deploy/compose.yml` | скелет будущего VPS, не замена двум верхним |

Канон поставки клиента: `docs/delivery.md`. Локальный цикл: `docs/local-cicd.md`.

## Что умеет скелет

Сервисы (имена фиксированы): `web`, `relay`, `blossom`, `turn`, `proxy`.

- `docker compose up` — только `web`: Caddy раздаёт `../dist` на порту **8088**, монтирует `config.example.json` как `/config.json`.
- `--profile full` — пытается поднять relay/blossom/turn. Образы relay/blossom помечены `FIXME` / `TODO`.
- `--profile vps` — Caddy на 80/443.

Прокси — **Caddy**. Traefik не используется.

Скопируйте `env.example` → `.env` (gitignore). Боевой пароль TURN только там, не в git.

Не поднимать этот compose параллельно с `server/coturn` или `agent/compose/` — порты 7777/8080/3478 пересекаются.

## Блокеры на Mac Mini M2 (darwin/arm64)

Это не «потом допишем в уме», а текущий факт:

- **strfry** собирается из C++/uWebSockets; в Docker на ARM часто падает линковка (в `agent/compose/relay.Dockerfile` уже есть обход для linux-сборки — этот скелет его не дублирует).
- **blossom-server** тянет `mattn/go-sqlite3` (cgo). Кросс в контейнере на M2 может требовать отдельного toolchain.
- **coturn** образ `coturn/coturn` обычно есть под arm64, но UDP-диапазон и `network_mode` на Desktop Docker — отдельная боль; для LAN на Mini проще Homebrew-путь `server/coturn/`.
- Сборка образов relay/blossom на darwin/arm64 **не** обязательна для этого скелета. Честный минимум — сервис `web` раздаёт статику.

Готовый рабочий Docker-бандл инстанса смотрите в `agent/compose/`, не здесь.

## Перенос на VPS

Чеклист: `docs/environments.md`.

Боевой остров **ugolok.tech** — `deploy/island/`: Caddy на хосте, relay/Blossom/TURN в Docker. Это снимок того, что крутится на VPS, без секрета TURN (`coturn.conf.example`, не `coturn.conf`).

Выкладка: push в `dev` → `test.ugolok.tech`; ручной merge в `prod` → `ugolok.tech`. Caddy-сайты в `deploy/caddy/`, тестовый остров в `deploy/island-test/`, скрипт `scripts/deploy-env.sh`.

## Подписанный config (`config.signed.json`)

Шаблоны `config.<env>.json`, `config-keys.json` (публичные ключи, сейчас заглушки), `config.<env>.signed.json` (результат подписи владельца), примеры Caddy — `caddy/relay-backup-port.caddy.example`, `caddy/config-signed.caddy.example` (вручную, не применяются деплоем). Инструкция: `docs/config.md`, «Подписанный конфиг».
