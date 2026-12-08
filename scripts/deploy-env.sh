#!/usr/bin/env bash
# Сборка PWA и выкладка на VPS: test.ugolok.tech (ветка dev) или ugolok.tech (ветка prod).
# Запускается Forgejo Actions на хосте (runs-on: ugolok) из корня репозитория.
# TURN больше не несёт статического пароля в сборке (этап 6, TZ-cicd-hardening) —
# клиент получает временные креды с /api/turn-credentials (turncreds-server,
# TURN_STATIC_AUTH_SECRET там же, не здесь). /opt/ugolok/secrets/build.env для
# сборки больше не нужен.
set -euo pipefail

ENV="${1:-}"
if [[ "$ENV" != "test" && "$ENV" != "prod" ]]; then
	echo "usage: $0 test|prod" >&2
	exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Этап 7 (TZ-cicd-hardening) — два быстрых push подряд не должны выполнять
# rsync --delete/docker compose one over the other; блокирующий flock (не -n)
# — второй прогон ЖДЁТ первого, не падает. Отдельный лок на test/prod: они
# пишут в разные $WWW и не конфликтуют друг с другом.
exec 9>"/tmp/ugolok-deploy-$ENV.lock"
flock 9

if [[ "$ENV" == "test" ]]; then
	WWW="${UGOLK_WWW_TEST:-/var/www/ugolok-test}"
	RELAY_JSON='["wss://relay.test.ugolok.tech"]'
	BLOSSOM_JSON='["https://blossom.test.ugolok.tech"]'
	ISLAND_SRC="$ROOT/deploy/island-test"
	ISLAND_DST="${UGOLK_ISLAND_TEST:-/opt/ugolok/island-test}"
	CADDY_SITE=test.caddy
	CADDY_MODE=site
else
	WWW="${UGOLK_WWW_PROD:-/var/www/ugolok}"
	RELAY_JSON='["wss://relay.ugolok.tech"]'
	BLOSSOM_JSON='["https://blossom.ugolok.tech"]'
	ISLAND_SRC="$ROOT/deploy/island"
	ISLAND_DST="${UGOLK_ISLAND_PROD:-/opt/ugolok/island}"
	CADDY_SITE=prod.caddy
	CADDY_MODE=full
fi

# Только СВОЙ STUN/TURN (AUDIT-EGOROD, соседняя находка): публичный STUN третьей
# стороны отдавал бы ей IP каждого звонящего и ломает инвариант «клиент ходит
# только в свой инстанс» (GATEWAY-TZ-1 §1); свой coturn STUN обслуживает сам.
# Только urls — ни username, ни credential (этап 6): временные TURN-креды
# клиент запрашивает у /api/turn-credentials в рантайме, не из сборки.
ICE_JSON='[{"urls":"stun:ugolok.tech:3478"},{"urls":"turn:ugolok.tech:3478?transport=udp"},{"urls":"turn:ugolok.tech:3478?transport=tcp"}]'

echo "deploy-env: env=$ENV www=$WWW"

ICE_FILE="$(mktemp)"
printf '%s' "$ICE_JSON" >"$ICE_FILE"
trap 'rm -f "$ICE_FILE"' EXIT

# --- AUDIT-EGOROD H1: снимок перед выкладкой, проверка здоровья, откат ---------
# Раньше выкладка перекладывала PWA rsync --delete поверх и делала compose up без
# единой копии данных, без проверки «поднялось ли по делу» и без пути назад.
# Теперь (только prod — у test нет собственных образов и данных пользователей):
#   1. бэкап данных relay/Blossom (scripts/island-backup.sh);
#   2. снимок прежнего PWA, конфигов острова и тегов образов (:prev);
#   3. после compose up — scripts/island-health.sh; провал → откат кода
#      (PWA, конфиги, образы) и exit 1. Данные пользователей автоматически НЕ
#      откатываются: пока шла выкладка, люди уже успели что-то записать —
#      восстановление данных только руками из снимка (scripts/island-restore.md).
STATE_DIR="${UGOLK_STATE_DIR:-/var/lib/ugolok/deploy}"
WWW_PREV="$STATE_DIR/www-prev-$ENV"
ISLAND_PREV="$STATE_DIR/island-prev-$ENV"
BIN_DIR="${UGOLK_BIN:-/opt/ugolok/bin}"
HAVE_STATE_DIR=0
if [[ "$ENV" == "prod" ]] && mkdir -p "$STATE_DIR" 2>/dev/null; then
	HAVE_STATE_DIR=1
elif [[ "$ENV" == "prod" ]]; then
	echo "deploy-env: нет доступа к $STATE_DIR — снимок для отката не будет сохранён" >&2
fi
ISLAND_EXCLUDES=(--exclude relay-src --exclude blossom-src --exclude agent-src --exclude policy --exclude policy-conf --exclude '.git')
# ugolok-blossom здесь нет: образ пинуется тегом в compose, откат — сменой тега.
DEPLOY_IMAGES=(ugolok-strfry ugolok-turncreds-server)

pre_deploy_backup() {
	[[ "$ENV" == "prod" ]] || return 0
	if [[ -x "$ROOT/scripts/island-backup.sh" ]]; then
		if ! bash "$ROOT/scripts/island-backup.sh"; then
			if [[ "${UGOLK_BACKUP_REQUIRED:-0}" == "1" ]]; then
				echo "deploy-env: бэкап не удался, UGOLK_BACKUP_REQUIRED=1 — выкладка отменена" >&2
				exit 1
			fi
			echo "deploy-env: ВНИМАНИЕ — бэкап перед выкладкой не удался, выкладка продолжается без него (UGOLK_BACKUP_REQUIRED=1 делает это ошибкой)" >&2
		fi
	fi
}

snapshot_www() {
	[[ "$HAVE_STATE_DIR" == 1 && -d "$WWW" ]] || return 0
	# /dl/ — пакеты экрана «Скачать» (scripts/sync-downloads.sh по cron), не
	# часть сборки: ни в снимок, ни под --delete при откате/выкладке.
	mkdir -p "$WWW_PREV" && rsync -a --delete --omit-dir-times --exclude '/dl/' "$WWW/" "$WWW_PREV/" || echo "deploy-env: снимок PWA не сохранён" >&2
}

snapshot_island() {
	[[ "$HAVE_STATE_DIR" == 1 && -d "$ISLAND_DST" ]] || return 0
	mkdir -p "$ISLAND_PREV" && rsync -a --delete --omit-dir-times "${ISLAND_EXCLUDES[@]}" "$ISLAND_DST/" "$ISLAND_PREV/" || echo "deploy-env: снимок конфигов острова не сохранён" >&2
	for img in "${DEPLOY_IMAGES[@]}"; do
		docker image inspect "$img:local" >/dev/null 2>&1 && docker tag "$img:local" "$img:prev" || true
	done
}

# Перезапускает контейнер, если изменились файлы, которые он монтирует с хоста
# (compose up -d этого не замечает). stamp хранит отпечаток прошлой выкладки; первый запуск
# без отпечатка перезапускает один раз (безвредно) и запоминает.
restart_if_changed() {
	local container="$1" stamp="$2"; shift 2
	local now prev=""
	now="$(cat "$@" 2>/dev/null | sha256sum | awk '{print $1}')"
	[[ -f "$stamp" ]] && prev="$(cat "$stamp")"
	if [[ "$now" == "$prev" ]]; then
		return 0
	fi
	if docker inspect "$container" >/dev/null 2>&1; then
		echo "deploy-env: изменились смонтированные файлы — перезапускаю $container"
		if docker restart "$container" >/dev/null 2>&1; then
			echo "$now" >"$stamp" 2>/dev/null || true
		else
			echo "deploy-env: не удалось перезапустить $container (отпечаток не сохранён, повтор при следующей выкладке)" >&2
		fi
	else
		echo "deploy-env: контейнера $container нет — перезапуск пропущен" >&2
	fi
}

# Публичный ключ острова лежит в federation.env на хосте, не в git.
# В strfry.conf подставляем только FEDERATION_ISLAND_PUBKEY. Секрет не печатаем.
# rsync выше затирает info.self пустой строкой из репозитория — возвращаем ключ хоста.
apply_federation_self() {
	local envfile conf pubkey cur tmp
	if [[ "$ENV" == "test" ]]; then
		envfile="/var/lib/ugolok/test/federation/federation.env"
	else
		envfile="/var/lib/ugolok/federation/federation.env"
	fi
	conf="$ISLAND_DST/strfry.conf"
	[[ -f "$conf" ]] || return 0
	local i
	for i in 1 2 3 4 5 6 7 8 9 10; do
		[[ -f "$envfile" ]] && break
		# Ключ появляется, только если в peers уже есть relay и сервер стартовал.
		if [[ -f "$ISLAND_DST/policy-conf/peers.json" ]] && grep -q '"relay"' "$ISLAND_DST/policy-conf/peers.json"; then
			sleep 2
		else
			break
		fi
	done
	[[ -f "$envfile" ]] || return 0
	pubkey="$(awk -F= '$1=="FEDERATION_ISLAND_PUBKEY"{print $2; exit}' "$envfile" 2>/dev/null || true)"
	pubkey="$(printf '%s' "$pubkey" | tr -d '\"[:space:]' | tr 'A-F' 'a-f')"
	if [[ ! "$pubkey" =~ ^[0-9a-f]{64}$ ]]; then
		echo "deploy-env: публичный ключ федерации не прочитан, info.self не меняю" >&2
		return 0
	fi
	cur="$(awk -F= '/^[[:space:]]*self[[:space:]]*=/{gsub(/["[:space:]]/,"",$2); print $2; exit}' "$conf")"
	if [[ "$cur" == "$pubkey" ]]; then
		return 0
	fi
	tmp="$(mktemp)"
	awk -v pk="$pubkey" '
		/^[[:space:]]*self[[:space:]]*=/ && !done {
			match($0, /^[[:space:]]*/)
			print substr($0, 1, RLENGTH) "self = \"" pk "\""
			done=1
			next
		}
		{ print }
	' "$conf" >"$tmp"
	if ! grep -q "self = \"$pubkey\"" "$tmp"; then
		rm -f "$tmp"
		echo "deploy-env: в strfry.conf нет строки self, info.self не меняю" >&2
		return 0
	fi
	cat "$tmp" >"$conf"
	rm -f "$tmp"
	echo "deploy-env: info.self обновлён, перезапускаю relay"
	if [[ "$ENV" == "test" ]]; then
		docker restart "${RELAY_CONTAINER:-ugolok-test-relay}" >/dev/null
	else
		docker restart "${RELAY_CONTAINER:-ugolok-relay}" >/dev/null
	fi
}

rollback_deploy() {
	echo "deploy-env: ОТКАТ кода к предыдущей версии" >&2
	if [[ -d "$WWW_PREV" ]]; then
		rsync -a --delete --omit-dir-times --exclude '/dl/' "$WWW_PREV/" "$WWW/" || echo "deploy-env: не удалось откатить PWA" >&2
	fi
	if [[ -d "$ISLAND_PREV" ]]; then
		rsync -a --delete --omit-dir-times "${ISLAND_EXCLUDES[@]}" --exclude coturn.conf --exclude turncreds.env --exclude push-bridge.env --exclude push-bridge-plugin.env --exclude .env --exclude blossom.env "$ISLAND_PREV/" "$ISLAND_DST/" || echo "deploy-env: не удалось откатить конфиги" >&2
	fi
	for img in "${DEPLOY_IMAGES[@]}"; do
		docker image inspect "$img:prev" >/dev/null 2>&1 && docker tag "$img:prev" "$img:local" || true
	done
	docker compose -f "$ISLAND_DST/docker-compose.yml" --project-directory "$ISLAND_DST" up -d --no-build --force-recreate \
		|| echo "deploy-env: откат образов не удался — нужен ручной разбор" >&2
	bash "$ROOT/scripts/island-health.sh" "$ENV" || echo "deploy-env: и ПОСЛЕ отката остров нездоров — вмешательство оператора" >&2
}

# Кэш — оптимизация, не обязательное условие деплоя: если каталог ещё не
# создан оператором ([VPS], docs/environments.md) или /var/cache недоступен
# для записи uid раннера, просто не монтируем его — контейнер использует
# свой внутренний /tmp/npm (без переиспользования между прогонами), но
# деплой не падает целиком из-за отсутствующей оптимизации.
NPM_CACHE="${UGOLK_NPM_CACHE:-/var/cache/ugolok-npm}"
NPM_CACHE_MOUNT=()
if mkdir -p "$NPM_CACHE" 2>/dev/null; then
	NPM_CACHE_MOUNT=(-v "$NPM_CACHE:/tmp/npm")
else
	echo "deploy-env: нет доступа к $NPM_CACHE — npm-кэш этого прогона не переживёт контейнер" >&2
fi

# Этап 7 — хеш сборки с ХОСТА, не полагаясь на git внутри --rm-контейнера:
# node:22-bookworm его несёт (buildpack-deps), но это неявная зависимость от
# конкретного базового образа; на хосте git точно есть (сюда же клонировал
# Forgejo Actions). vite.config.js's BUILD_HASH берёт process.env.BUILD_HASH
# первым приоритетом — если он задан, git внутри контейнера не вызывается вовсе.
BUILD_HASH="$(git -C "$ROOT" rev-parse --short HEAD)"

# Публичный ключ администратора острова — с хоста или из env, в git не кладём.
# Файл: 64 hex без префикса npub. Один и тот же на test и prod.
if [[ -z "${BUILD_ADMIN_PUBKEY:-}" ]]; then
	ADMIN_PUBKEY_FILE="${UGOLK_ADMIN_PUBKEY_FILE:-/opt/ugolok/secrets/admin-pubkey}"
	if [[ -f "$ADMIN_PUBKEY_FILE" ]]; then
		BUILD_ADMIN_PUBKEY="$(tr -d '[:space:]' < "$ADMIN_PUBKEY_FILE")"
	fi
fi
if [[ -n "${BUILD_ADMIN_PUBKEY:-}" && ! "$BUILD_ADMIN_PUBKEY" =~ ^[0-9a-fA-F]{64}$ ]]; then
	echo "deploy-env: BUILD_ADMIN_PUBKEY не 64 hex — в сборку не передаю" >&2
	BUILD_ADMIN_PUBKEY=""
fi
if [[ -n "${BUILD_ADMIN_PUBKEY:-}" ]]; then
	echo "deploy-env: BUILD_ADMIN_PUBKEY задан (64 hex)"
else
	echo "deploy-env: BUILD_ADMIN_PUBKEY пуст — канал проблем не создастся"
fi

# Сборка от uid runner-а: иначе dist/ принадлежит root и запись config.json падает.
# --memory/--memory-swap: сборка падает по OOM внутри контейнера, а не роняет
# Caddy/relay на хосте (4 ГБ RAM по факту, см. docs/environments.md "Осознанное
# отступление от ТЗ VPS"). Значения ориентировочные — подобрать по free -m.
docker run --rm \
	-u "$(id -u):$(id -g)" \
	-e HOME=/tmp \
	-e npm_config_cache=/tmp/npm \
	--memory="${UGOLK_BUILD_MEMORY:-2g}" \
	--memory-swap="${UGOLK_BUILD_MEMORY_SWAP:-3g}" \
	-v "$ROOT":/src \
	"${NPM_CACHE_MOUNT[@]+"${NPM_CACHE_MOUNT[@]}"}" \
	-v "$ICE_FILE":/ice.json:ro \
	-w /src \
	-e BUILD_DEFAULT_RELAYS="$RELAY_JSON" \
	-e BUILD_BOOTSTRAP_RELAYS="$RELAY_JSON" \
	-e BUILD_DEFAULT_BLOSSOM_SERVERS="$BLOSSOM_JSON" \
	-e UGOLK_INSTANCE="$ENV" \
	-e CONFIG_SIGNED="${CONFIG_SIGNED:-optional}" \
	-e BUILD_HASH="$BUILD_HASH" \
	-e BUILD_ADMIN_PUBKEY="${BUILD_ADMIN_PUBKEY:-}" \
	node:22-bookworm \
	bash -lc 'set -euo pipefail
export BUILD_DEFAULT_ICE_SERVERS="$(cat /ice.json)"
# ОТДЕЛЬНЫМИ строками, не через && — под set -e команда внутри A && B && C,
# кроме последней, НЕ триггерит errexit (задокументированное исключение bash),
# то есть провал npm test здесь молча проглатывался бы, node -e ниже всё
# равно писал бы config.json, и весь docker run вернул бы 0.
npm ci --ignore-scripts
npm test
npm run build
node -e "
const fs=require(\"fs\");
const ice=JSON.parse(fs.readFileSync(\"/ice.json\",\"utf8\"));
const relays=JSON.parse(process.env.BUILD_DEFAULT_RELAYS);
const blossom=JSON.parse(process.env.BUILD_DEFAULT_BLOSSOM_SERVERS);
const isProd=process.env.UGOLK_INSTANCE===\"prod\";
const name=isProd?\"ugolok.tech\":\"test.ugolok.tech\";
fs.writeFileSync(\"dist/config.json\", JSON.stringify({
  instanceName:name, relays, bootstrapRelays:relays, blossomServers:blossom, iceServers:ice,
  turnCredentialsUrl:\"/api/turn-credentials\",
  ...(isProd ? {pushBridge:\"https://relay.ugolok.tech/push\"} : {})
}, null, 2)+\"\\n\");
"
# Подписанный config (docs/config.md, «Подписанный конфиг»): подписывает ВЛАДЕЛЕЦ у себя на Mac
# (scripts/sign-config.mjs sign), в репозиторий кладётся только результат deploy/config.<env>.signed.json.
# Здесь только проверка и копирование: подпись, audience, срок и совпадение с только что собранным config.json.
# CONFIG_SIGNED=required — деплой падает без годного файла; optional (по умолчанию) — предупреждение и выкладка
# только плоского config.json (клиент в переходном режиме его примет). Нет файла и optional — тихо ничего не делаем.
signed="deploy/config.${UGOLK_INSTANCE}.signed.json"
mode="${CONFIG_SIGNED:-optional}"
if [ -f "$signed" ]; then
  aud=test.ugolok.tech; [ "$UGOLK_INSTANCE" = prod ] && aud=ugolok.tech
  rc=0
  node scripts/sign-config.mjs verify "$signed" --audience "$aud" --match dist/config.json || rc=$?
  if [ "$rc" = 0 ] || [ "$rc" = 3 ]; then
    cp "$signed" dist/config.signed.json
    echo "deploy-env: config.signed.json выложен ($signed)"
  elif [ "$mode" = required ]; then
    echo "deploy-env: $signed не годен (код $rc), CONFIG_SIGNED=required" >&2
    exit 1
  else
    echo "deploy-env: ПРЕДУПРЕЖДЕНИЕ — $signed не годен (код $rc), выкладываю только config.json" >&2
  fi
elif [ "$mode" = required ]; then
  echo "deploy-env: нет $signed, CONFIG_SIGNED=required" >&2
  exit 1
fi'

if [[ ! -f dist/index.html || ! -f dist/service-worker.js || ! -f dist/config.json ]]; then
	echo "deploy-env: нет dist/index.html, service-worker.js или config.json" >&2
	exit 1
fi

bash "$ROOT/scripts/check-dist-size.sh"

pre_deploy_backup
snapshot_www
mkdir -p "$WWW"
# без owner/group: каталог www принадлежит caddy, runner — ugolok; -a иначе падает на chgrp.
# --omit-dir-times: живая проверка (прод, run #30) — "$WWW" (уже существующий,
# не создан этим же скриптом) принадлежит не ugolok, а utimensat() на чужую
# ДИРЕКТОРИЮ (не файл) требует владения даже при наличии права записи внутрь —
# без этого флага rsync доходил до конца успешно, но падал (exit 23) именно
# на попытке проставить время самому каталогу назначения, роняя весь деплой
# ПОСЛЕ того, как все файлы уже скопировались.
rsync -rltD --omit-dir-times --delete --delay-updates \
	--exclude '.git' \
	--exclude '/dl/' \
	dist/ "$WWW/"

if [[ -d "$ISLAND_SRC" ]]; then
	snapshot_island
	mkdir -p "$ISLAND_DST"
	# turncreds.env — секрет оператора (этап 6), как и coturn.conf: не в git,
	# живёт только в $ISLAND_DST. Живая проверка (прод, run #33) — без этого
	# исключения --delete стирал его же в ЭТОМ прогоне, до docker compose up,
	# который его тут же требует (env_file) — деплой ронял то, что сам создал
	# оператор минуту назад. push-bridge.env/push-bridge-plugin.env (Э-PUSH
	# П1) — тот же самый класс бага, живая проверка (прод, run 210,
	# 2026-10-01): созданы вручную на VPS ЗАРАНЕЕ (см. deploy/island/README.md,
	# «Секрет push-моста»), этот rsync стёр их в первом же prod-деплое после
	# добавления push-bridge-server в docker-compose.yml, тот тут же потребовал
	# их обратно (env_file) и упал.
	# .env (notify-webhook, island-test) — COMPOSE_PROFILES=push оператора, живёт только
	# на VPS; без исключения --delete стирал бы его до docker compose up, и профиль push
	# (ntfy + мост) никогда бы не поднялся.
	# blossom.env — ключи S3/R2 оператора (не в git). Тот же класс: --delete стёр бы
	# файл в этом прогоне, до docker compose up. env_file у Blossom необязателен
	# (нет файла — остаётся диск), но уже положенный секрет затирать нельзя.
	rsync -a --omit-dir-times --delete \
		--exclude 'relay-src' \
		--exclude 'blossom-src' \
		--exclude 'agent-src' \
		--exclude 'coturn.conf' \
		--exclude 'turncreds.env' \
		--exclude 'push-bridge.env' \
		--exclude 'push-bridge-plugin.env' \
		--exclude '.env' \
		--exclude 'blossom.env' \
		--exclude 'policy' \
		--exclude 'policy-conf' \
		--exclude '.git' \
		"$ISLAND_SRC/" "$ISLAND_DST/"
	# turncreds-server (этап 6) собирается из agent/ этого же клона — в отличие
	# от relay-src/blossom-src (сторонний upstream, забутстрапленный один раз
	# оператором), agent/ — наш код и обязан обновляться на КАЖДЫЙ деплой.
	# Живая проверка (прод, run #36) — без этого шага docker compose падал:
	# "unable to prepare context: path /opt/agent not found" (context в
	# docker-compose.yml относительный, от $ISLAND_DST, а не от репозитория).
	if [[ -d "$ROOT/agent" ]]; then
		rsync -a --omit-dir-times --delete --exclude '.git' "$ROOT/agent/" "$ISLAND_DST/agent-src/"
	fi
	# AUDIT-EGOROD G1/G4: код плагина политики записи (монтируется в контейнер relay,
	# см. deploy/island/docker-compose.yml) и редактируемые оператором файлы.
	# policy — код, перезаписывается каждый деплой; policy-conf — правки оператора
	# на хосте, НИКОГДА не перезаписываются (создаются только если их нет).
	# notify-webhook (решение 10): политика записи и push-forward — и на test,
	# чтобы тестовый relay пересылал события мосту так же, как боевой.
	if [[ "$ENV" == "prod" || "$ENV" == "test" ]]; then
		POLICY_DST="$ISLAND_DST/policy"
		mkdir -p "$POLICY_DST/server/strfry" "$POLICY_DST/src/domain/discovery" "$ISLAND_DST/policy-conf"
		for f in whitelist-plugin.mjs write-policy.mjs rate-limit.mjs push-forward.mjs; do
			install -m 755 "$ROOT/server/strfry/$f" "$POLICY_DST/server/strfry/$f"
		done
		for f in wordfilter.js discovery-expiry.js stopwords.json; do
			install -m 644 "$ROOT/src/domain/discovery/$f" "$POLICY_DST/src/domain/discovery/$f"
		done
		# В контейнере нет корневого package.json репозитория: без "type":"module"
		# Node читает wordfilter.js как CommonJS и плагин падает на import (найдено
		# пробным запуском под alpine:3.18 + nodejs на VPS).
		printf '{"type":"module"}\n' >"$POLICY_DST/package.json"
		[[ -f "$ISLAND_DST/policy-conf/whitelist.json" ]] || echo '["*"]' >"$ISLAND_DST/policy-conf/whitelist.json"
		[[ -f "$ISLAND_DST/policy-conf/peers.json" ]] || printf '{\n\t"kinds": [],\n\t"peers": []\n}\n' >"$ISLAND_DST/policy-conf/peers.json"
		[[ -f "$ISLAND_DST/policy-conf/policy.json" ]] || printf '{\n\t"mode": "open"\n}\n' >"$ISLAND_DST/policy-conf/policy.json"
		# Каталоги 755 и JSON 644. umask 077 оставляет drwx------ root: strfry
		# не входит в каталог, Node пишет MODULE_NOT_FOUND, запись — internal error.
		chmod 755 "$POLICY_DST" "$POLICY_DST/server" "$POLICY_DST/server/strfry" \
			"$POLICY_DST/src" "$POLICY_DST/src/domain" "$POLICY_DST/src/domain/discovery" \
			"$ISLAND_DST/policy-conf"
		chmod 644 "$POLICY_DST/package.json" \
			"$ISLAND_DST/policy-conf/whitelist.json" \
			"$ISLAND_DST/policy-conf/peers.json" \
			"$ISLAND_DST/policy-conf/policy.json"
	fi
	if [[ "$ENV" == "prod" ]]; then
		# скрипты эксплуатации — рядом с apply-caddy.sh, чтобы systemd-юниты не
		# зависели от временного каталога раннера
		if [[ -d "$BIN_DIR" && -w "$BIN_DIR" ]]; then
			for f in island-backup.sh island-health.sh island-watchdog.sh sync-downloads.sh; do
				install -m 755 "$ROOT/scripts/$f" "$BIN_DIR/$f" || true
			done
		fi
		# деплой перезаписал blossom-config.yml — если сторож диска держит запись
		# закрытой, повторно применить рубильник
		[[ -x "$BIN_DIR/island-watchdog.sh" ]] && "$BIN_DIR/island-watchdog.sh" --reapply || true
	fi
	# Blossom — готовый образ форка по пинованному тегу из docker-compose.yml
	# (prod и test). Ничего не собираем: смена тега в compose + up -d сама
	# подтягивает образ и пересоздаёт контейнер. Раньше здесь был checkout
	# апстрима, применение deploy/island/patches и docker compose build.
	# Buildx 0.38 не читает Dockerfile снаружи build context: Compose 5.6
	# даёт --allow fs.read только на сам context. Живая проверка (прод,
	# run 364) — up --build падал сразу на turncreds-server.Dockerfile,
	# лежавшем на уровень выше agent-src. Тестовый остров эти файлы не
	# несёт и образы не собирает.
	if [[ -f "$ISLAND_DST/turncreds-server.Dockerfile" ]]; then
		install -m 644 "$ISLAND_DST/turncreds-server.Dockerfile" "$ISLAND_DST/agent-src/turncreds-server.Dockerfile"
		install -m 644 "$ISLAND_DST/push-bridge-server.Dockerfile" "$ISLAND_DST/agent-src/push-bridge-server.Dockerfile"
		install -m 644 "$ISLAND_DST/relay.Dockerfile" "$ISLAND_DST/relay-src/relay.Dockerfile"
	elif [[ -d "$ISLAND_DST/agent-src" ]]; then
		# test: собирается только push-bridge-server (профиль "push"), Dockerfile — боевой.
		install -m 644 "$ROOT/deploy/island/push-bridge-server.Dockerfile" "$ISLAND_DST/agent-src/push-bridge-server.Dockerfile"
	fi
	if [[ -f "$ISLAND_DST/docker-compose.yml" ]]; then
		# --build: без него compose переиспользует уже существующий образ
		# ugolok-turncreds-server:local как есть, даже если agent-src только что
		# обновился — тег статический, compose не видит, что исходники изменились.
		# Живая проверка (прод, run #42) — /api/turn-credentials оставался 502
		# ПОСЛЕ фикса 127.0.0.1->0.0.0.0 в коде: контейнер не пересобрался,
		# работал старый образ со старой привязкой.
		docker compose -f "$ISLAND_DST/docker-compose.yml" --project-directory "$ISLAND_DST" up -d --build

		# `compose up -d` пересоздаёт контейнер только при смене образа/его параметров в compose.
		# Файлы, смонтированные с хоста (конфиг и код политики relay, конфиг Blossom), он НЕ
		# замечает: плагин политики — долгоживущий процесс и работал бы на старом коде. Поэтому
		# точечно перезапускаем ТОЛЬКО тот сервис, у которого изменились такие файлы (отпечаток
		# по репозиторию, не по хосту: watchdog сам правит blossom-config.yml на хосте). Не
		# «перезапускать всё»: на хосте живут Forgejo с раннером (перезапуск убил бы саму
		# CI-задачу), почта и coturn (обрыв звонков).
		if [[ "$ENV" == "test" ]]; then
			RELAY_RESTART_C="${RELAY_CONTAINER:-ugolok-test-relay}"; BLOSSOM_RESTART_C="${BLOSSOM_CONTAINER:-ugolok-test-blossom}"
		else
			RELAY_RESTART_C="${RELAY_CONTAINER:-ugolok-relay}"; BLOSSOM_RESTART_C="${BLOSSOM_CONTAINER:-ugolok-blossom}"
		fi
		STAMP_DIR="$ISLAND_DST/.restart-stamps"
		mkdir -p "$STAMP_DIR" 2>/dev/null || true
		RELAY_FILES=("$ISLAND_SRC/strfry.conf")
		if [[ "$ENV" == "prod" || "$ENV" == "test" ]]; then
			RELAY_FILES+=("$ROOT/server/strfry/whitelist-plugin.mjs" "$ROOT/server/strfry/write-policy.mjs" "$ROOT/server/strfry/rate-limit.mjs" "$ROOT/server/strfry/push-forward.mjs" "$ROOT/src/domain/discovery/wordfilter.js" "$ROOT/src/domain/discovery/discovery-expiry.js" "$ROOT/src/domain/discovery/stopwords.json")
		fi
		restart_if_changed "$RELAY_RESTART_C" "$STAMP_DIR/relay" "${RELAY_FILES[@]}"
		restart_if_changed "$BLOSSOM_RESTART_C" "$STAMP_DIR/blossom" "$ISLAND_SRC/blossom-config.yml"
		apply_federation_self
	fi
	# AUDIT-EGOROD H1: «поднялось» != «работает». Провал проверки на prod откатывает
	# код (см. rollback_deploy); на test — только красный прогон.
	if [[ -f "$ISLAND_DST/docker-compose.yml" ]]; then
		if ! bash "$ROOT/scripts/island-health.sh" "$ENV"; then
			if [[ "$ENV" == "prod" ]]; then
				rollback_deploy
			fi
			echo "deploy-env: проверка здоровья после выкладки не пройдена" >&2
			exit 1
		fi
	fi
fi

# SEO — сообщить Яндексу/Bing (IndexNow) об изменившихся страницах. Только prod
# (test закрыт noindex) и только после успешной проверки здоровья выше; сравнение
# со снимком прежней выкладки $WWW_PREV. Скрипт сам никогда не валит выкладку.
# UGOLK_INDEXNOW=0 — выключить.
if [[ "$ENV" == "prod" && "${UGOLK_INDEXNOW:-1}" == "1" ]]; then
	INDEXNOW_PREV=""
	[[ "$HAVE_STATE_DIR" == "1" ]] && INDEXNOW_PREV="$WWW_PREV"
	bash "$ROOT/scripts/indexnow-ping.sh" "$WWW" "$INDEXNOW_PREV" "https://ugolok.tech" || true
fi

APPLY_CADDY="${UGOLK_APPLY_CADDY:-/opt/ugolok/bin/apply-caddy.sh}"
if [[ -x "$APPLY_CADDY" ]]; then
	if [[ "${EUID}" -eq 0 ]]; then
		"$APPLY_CADDY" "$CADDY_MODE" "$ROOT" "$CADDY_SITE"
	elif ! sudo -n "$APPLY_CADDY" "$CADDY_MODE" "$ROOT" "$CADDY_SITE"; then
		echo "deploy-env: apply-caddy не применился (sudo -n) — Caddy не трогаем" >&2
	fi
else
	echo "deploy-env: нет $APPLY_CADDY — Caddy не трогаем (первый bootstrap на VPS)" >&2
fi

echo "deploy-env: done $ENV -> $WWW"
