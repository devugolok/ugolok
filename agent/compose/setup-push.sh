#!/usr/bin/env bash
# Self-host: ntfy + push-bridge-server + плагин strfry.
# Секреты пишет сам, без ручных docker compose exec из deploy/island/README.md.
# Google/FCM не используются. Канал вебхуков (PUSH_WEBHOOK_ENABLED) не включается.
# Повторный запуск не вращает уже записанный токен ntfy.
set -euo pipefail

log() { echo "[setup-push] $*"; }
die() { echo "[setup-push] ОШИБКА: $*" >&2; exit 1; }

env_value() {
	local file="$1" key="$2" line
	[ -f "$file" ] || return 0
	line="$(grep -E "^${key}=" "$file" | head -1 || true)"
	printf '%s' "${line#${key}=}"
}

token_ok() {
	local value="$1"
	[ -n "$value" ] && [ "$value" != "CHANGE_ME" ]
}

# https://<домен relay>/push — не из IP и порта агента.
push_public_prefix() {
	local domain="$1"
	domain="$(printf '%s' "$domain" | tr -d '[:space:]')"
	[ -n "$domain" ] || die "RELAY_DOMAIN пуст."
	case "$domain" in
		*://*|*/|*\\*|*:* ) die "RELAY_DOMAIN должен быть именем хоста, без схемы и порта: ${domain}" ;;
	esac
	printf 'https://%s/push' "$domain"
}

copy_policy() {
	local src="$1" dst="$2" conf="$3" f saved_umask
	[ -f "$src/server/strfry/whitelist-plugin.mjs" ] || die "нет плагина strfry в ${src}/server/strfry"
	# Плагин запускает strfry (uid 1000), не root. umask 077 оставляет каталоги
	# drwx------: файл внутри 0644, но зайти в каталог нельзя. Node 18 тогда
	# пишет MODULE_NOT_FOUND, а strfry отдаёт клиенту error: internal error.
	# chmod на каждом запуске чинит и новое дерево, и уже лежащее.
	saved_umask="$(umask)"
	umask 022
	mkdir -p "$dst/server/strfry" "$dst/src/domain/discovery" "$conf"
	for f in whitelist-plugin.mjs write-policy.mjs rate-limit.mjs push-forward.mjs; do
		cp "$src/server/strfry/$f" "$dst/server/strfry/$f"
		chmod 644 "$dst/server/strfry/$f"
	done
	for f in wordfilter.js discovery-expiry.js stopwords.json; do
		cp "$src/src/domain/discovery/$f" "$dst/src/domain/discovery/$f"
		chmod 644 "$dst/src/domain/discovery/$f"
	done
	printf '%s\n' '{"type":"module"}' >"$dst/package.json"
	chmod 644 "$dst/package.json"
	# ["*"] — как открытый self-host сейчас: писать может любой ключ.
	# Пустой whitelist плагин понял бы как «не писать никому».
	if [ ! -f "$conf/whitelist.json" ]; then
		printf '%s\n' '["*"]' >"$conf/whitelist.json"
	fi
	if [ ! -f "$conf/peers.json" ]; then
		printf '%s\n' '{"kinds":[],"peers":[]}' >"$conf/peers.json"
	fi
	if [ ! -f "$conf/policy.json" ]; then
		printf '%s\n' '{"mode":"open"}' >"$conf/policy.json"
	fi
	chmod 755 "$dst" "$dst/server" "$dst/server/strfry" "$dst/src" "$dst/src/domain" "$dst/src/domain/discovery" "$conf"
	chmod 644 "$conf/whitelist.json" "$conf/peers.json" "$conf/policy.json"
	umask "$saved_umask"
}

write_plugin_env() {
	local file="$1" token="$2"
	umask 077
	cat >"$file" <<EOF
PUSH_BRIDGE_INTERNAL_URL=http://push-bridge-server:8091/internal/event
PUSH_BRIDGE_INTERNAL_TOKEN=${token}
EOF
	chmod 600 "$file"
}

# blossom.env обязателен для разбора всего compose-файла, даже когда
# поднимаем только ntfy. Содержимое существующего файла не трогаем.
ensure_blossom_env() {
	local file="$1"
	if [ ! -f "$file" ]; then
		umask 077
		printf '%s\n' '# Секреты Blossom (ключи S3 и т.п.). Права 600, не коммитить.' >"$file"
	fi
	chmod 600 "$file"
}

write_bridge_env() {
	local file="$1" internal="$2" ntfy_token="$3" prefix="$4"
	umask 077
	cat >"$file" <<EOF
PUSH_INTERNAL_TOKEN=${internal}
PUSH_NTFY_TOKEN=${ntfy_token}
PUSH_NTFY_BASE_URL=http://ntfy:80
PUSH_REGISTER_URL=${prefix}/register
PUSH_PUBLIC_TOPIC_PREFIX=${prefix}
PUSH_DB_PATH=/app/data/push.db
PUSH_LISTEN=0.0.0.0:8091
EOF
	chmod 600 "$file"
	# Вебхуки не включаем: на боевом это отдельный рубильник.
	if grep -q '^PUSH_WEBHOOK_ENABLED=1' "$file"; then
		die "PUSH_WEBHOOK_ENABLED=1 оказался в ${file}"
	fi
}

compose() {
	docker compose --project-directory "$COMPOSE_DIR" -f "$COMPOSE_DIR/docker-compose.yml" "$@"
}

wait_ntfy() {
	local i
	for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
		# Образ ntfy не содержит wget. С хоста — curl на проброшенный порт.
		# Из контейнера — сам бинарь ntfy, он открывает auth.db.
		if curl -fsS --max-time 2 http://127.0.0.1:2586/v1/health >/dev/null 2>&1; then
			return 0
		fi
		if compose exec -T ntfy ntfy user list >/dev/null 2>&1; then
			return 0
		fi
		sleep 1
	done
	die "ntfy не поднялся"
}

extract_ntfy_token() {
	local out="$1" token
	token="$(printf '%s\n' "$out" | sed -n 's/.*\(tk_[A-Za-z0-9][A-Za-z0-9]*\).*/\1/p' | head -1)"
	printf '%s' "$token"
}

if [ "${UGOLK_PUSH_SETUP_LIB:-}" = "1" ]; then
	return 0 2>/dev/null || exit 0
fi

COMPOSE_DIR="${COMPOSE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
UGOLK_ROOT="${UGOLK_ROOT:-$(cd "$COMPOSE_DIR/../.." && pwd)}"
: "${RELAY_DOMAIN:?RELAY_DOMAIN обязателен}"
: "${BLOSSOM_DOMAIN:?BLOSSOM_DOMAIN обязателен}"
export RELAY_DOMAIN BLOSSOM_DOMAIN

command -v openssl >/dev/null 2>&1 || die "нужен openssl (секрет моста)."
command -v docker >/dev/null 2>&1 || die "нужен docker."

PREFIX="$(push_public_prefix "$RELAY_DOMAIN")"
copy_policy "$UGOLK_ROOT" "$COMPOSE_DIR/policy" "$COMPOSE_DIR/policy-conf"

BRIDGE_ENV="$COMPOSE_DIR/push-bridge.env"
PLUGIN_ENV="$COMPOSE_DIR/push-bridge-plugin.env"
INTERNAL="$(env_value "$PLUGIN_ENV" PUSH_BRIDGE_INTERNAL_TOKEN)"
NTFY_TOKEN="$(env_value "$BRIDGE_ENV" PUSH_NTFY_TOKEN)"

if token_ok "$INTERNAL" && token_ok "$NTFY_TOKEN"; then
	log "Секреты push уже есть, токен ntfy не меняю. Мост: ${PREFIX}"
	exit 0
fi

if ! token_ok "$INTERNAL"; then
	INTERNAL="$(openssl rand -hex 32)"
fi
write_plugin_env "$PLUGIN_ENV" "$INTERNAL"
# Файл нужен compose, даже пока токена ntfy ещё нет: пустой токен — «ещё не готово».
if ! token_ok "$NTFY_TOKEN"; then
	write_bridge_env "$BRIDGE_ENV" "$INTERNAL" "" "$PREFIX"
fi

log "Поднимаю ntfy и создаю токен публикации. Сам токен в журнал не пишу."
ensure_blossom_env "$COMPOSE_DIR/blossom.env"
compose up -d ntfy
wait_ntfy

PASS="$(openssl rand -hex 16)"
# ntfy 2.28: у роли admin команда access завершается с ненулевым кодом
# («access control entries have no effect»), и set -e обрывает скрипт
# до записи токена. Мосту хватает обычного пользователя и write-only.
# --ignore-exists не меняет роль, если прошлый прогон уже создал admin.
compose exec -T -e "NTFY_PASSWORD=${PASS}" ntfy ntfy user add --role=user --ignore-exists push-bridge
compose exec -T ntfy ntfy user change-role push-bridge user
OUT="$(compose exec -T ntfy ntfy token add --label=ugolok-bridge push-bridge)"
NTFY_TOKEN="$(extract_ntfy_token "$OUT")"
token_ok "$NTFY_TOKEN" || die "ntfy не вернул токен публикации."
compose exec -T ntfy ntfy access push-bridge '*' write-only
unset PASS OUT

write_bridge_env "$BRIDGE_ENV" "$INTERNAL" "$NTFY_TOKEN" "$PREFIX"
unset NTFY_TOKEN INTERNAL
log "Push-мост готов: ${PREFIX}. Вебхуки не включены."
