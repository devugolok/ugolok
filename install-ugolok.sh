#!/usr/bin/env bash
# Установщик своего сервера Уголка до пейринг-кода.
# Два входа, одна логика:
#   1. Одна команда — домен и IP уже в строке, вопросов нет.
#   2. Скачанный файл: chmod +x install-ugolok.sh && sudo ./install-ugolok.sh
#      Спросит только то, чего не передали.
# agent/install.sh вызывает этот же файл.
#
# Сайт Уголка сюда не ставится. На VPS не собирается strfry: relay и Blossom
# скачиваются готовыми образами. Сертификат запрашивается только после проверки,
# что A-записи домена смотрят на указанный IP.
#
# Тест подключает функции и не ставит пакеты:
#   UGOLK_INSTALL_LIB=1 source install-ugolok.sh
set -euo pipefail

UGOLK_SELF=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
	UGOLK_SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
fi

log() { printf '[установщик] %s\n' "$*" >&2; }
die() { printf '[установщик] %s\n' "$*" >&2; exit 1; }

# Образец одной команды. Домен и IP человек подставляет свои.
# Строка с паролем идёт до sudo: сам скрипт к этому моменту ещё не запущен.
ugolok_usage() {
	cat << 'EOF'
Если спросит пароль — это sudo на сервере, не пароль Уголка.

Нужен свой домен, не из зоны ugolok.tech. Сценарий «только IP» не сделан: голый адрес не принимается, сертификат выпускается на имя.

До пакетов и до образов скрипт смотрит память и свободный диск. Если машина меньше замера этого стека, он останавливается и ничего не ставит. Число ядер не проверяет.

Одна команда. Подставь свой домен и публичный IP, затем Enter:

echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10

Или скачай этот файл, разреши запуск и запусти. Скрипт спросит домен и IP:

chmod +x install-ugolok.sh
sudo ./install-ugolok.sh

Необязательно: --admin-pubkey (64 hex, публичный ключ из профиля),
--relay-domain и --files-domain, если имена для сообщений и файлов уже другие.
По умолчанию сообщения — relay.<домен>, файлы — files.<домен>, сам сервер — <домен>.
EOF
}

# NAY-109. Только публичный ключ. Пустая строка — ключ ещё не задан.
normalize_admin_pubkey() {
	local hex
	hex="$(printf '%s' "$1" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
	if [ -z "$hex" ]; then
		printf '%s' ""
		return 0
	fi
	if printf '%s' "$hex" | grep -Eq '^[0-9a-f]{64}$'; then
		printf '%s' "$hex"
		return 0
	fi
	return 1
}

# Поле adminPubkey в JSON-конфиге инстанса. Остальные поля не трогает.
write_admin_pubkey() {
	local file="$1" pubkey="$2"
	mkdir -p "$(dirname "$file")"
	if [ ! -f "$file" ]; then
		printf '{\n  "adminPubkey": "%s"\n}\n' "$pubkey" > "$file"
		chmod 644 "$file"
		return 0
	fi
	python3 - "$file" "$pubkey" << 'PY'
import json, sys
path, pubkey = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8") as fh:
    data = json.load(fh)
if not isinstance(data, dict):
    raise SystemExit("конфиг инстанса — не объект JSON")
data["adminPubkey"] = pubkey
with open(path, "w", encoding="utf-8") as fh:
    json.dump(data, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY
	chmod 644 "$file"
}

ugolok_norm_name() {
	local name="$1"
	name="$(printf '%s' "$name" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
	name="${name%.}"
	printf '%s' "$name"
}

# 0 — строка является IPv4. Старшие нули не считаем восьмеричными.
ugolok_is_ipv4() {
	local ip="$1" o1 o2 o3 o4 o
	printf '%s' "$ip" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || return 1
	IFS=. read -r o1 o2 o3 o4 << EOF
$ip
EOF
	for o in "$o1" "$o2" "$o3" "$o4"; do
		if [ "$((10#$o))" -gt 255 ]; then
			return 1
		fi
	done
	return 0
}

# Пусто, если адрес годится как публичный IP VPS. Иначе текст для человека.
ugolok_public_ip_problem() {
	local ip="$1" o1 o2
	if ! ugolok_is_ipv4 "$ip"; then
		printf '%s\n' "«${ip}» не похож на IPv4. Нужен адрес вида 203.0.113.10 из панели VPS."
		return 0
	fi
	IFS=. read -r o1 o2 _ _ << EOF
$ip
EOF
	o1=$((10#$o1))
	o2=$((10#$o2))
	if [ "$o1" -eq 10 ] || [ "$o1" -eq 127 ] || [ "$o1" -eq 0 ] || [ "$o1" -ge 224 ]; then
		printf '%s\n' "«${ip}» не публичный адрес. В панели VPS возьми внешний IP, не адрес из локальной сети и не 127.0.0.1."
		return 0
	fi
	if [ "$o1" -eq 192 ] && [ "$o2" -eq 168 ]; then
		printf '%s\n' "«${ip}» из домашней сети. Нужен публичный IP сервера в интернете."
		return 0
	fi
	if [ "$o1" -eq 169 ] && [ "$o2" -eq 254 ]; then
		printf '%s\n' "«${ip}» служебный, не адрес сервера в интернете."
		return 0
	fi
	if [ "$o1" -eq 172 ] && [ "$o2" -ge 16 ] && [ "$o2" -le 31 ]; then
		printf '%s\n' "«${ip}» из локальной сети. Нужен публичный IP VPS."
		return 0
	fi
	if [ "$o1" -eq 100 ] && [ "$o2" -ge 64 ] && [ "$o2" -le 127 ]; then
		printf '%s\n' "«${ip}» не виден всему интернету. В панели VPS возьми публичный IP."
		return 0
	fi
	return 0
}

# Пусто, если имя годится. Иначе текст: голый IP, зона ugolok.tech, мусор.
ugolok_domain_problem() {
	local name
	name="$(ugolok_norm_name "$1")"
	if [ -z "$name" ]; then
		printf '%s\n' "Домен пустой. Напиши имя, которое купил, например example.com."
		return 0
	fi
	case "$name" in
		*://*)
			printf '%s\n' "«${name}» содержит https://. Напиши только имя, например example.com."
			return 0
			;;
	esac
	if ugolok_is_ipv4 "$name"; then
		printf '%s\n' "Голый IP вместо домена не подходит. Сертификат выпускается на имя. На голый адрес он самоподписанный, и приложение на Android часто отвечает «Failed to fetch». Укажи свой домен."
		return 0
	fi
	case "$name" in
		ugolok.tech|*.ugolok.tech)
			printf '%s\n' "Домен под ugolok.tech не принимаю. Это зона официального сайта. Если её закроют, пропадёт и твой сервер. Нужен домен, который купил ты."
			return 0
			;;
	esac
	if ! printf '%s' "$name" | grep -Eq '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'; then
		printf '%s\n' "«${name}» не похож на домен. Нужно имя вроде example.com, без пробелов, порта и пути."
		return 0
	fi
	return 0
}

# AGENT_DOMAIN — сам домен (в браузере на нём нормален 404).
# Сообщения и файлы — отдельные имена, чтобы сертификаты не путались.
ugolok_apply_names() {
	local domain
	domain="$(ugolok_norm_name "$1")"
	AGENT_DOMAIN="$domain"
	if [ -z "${RELAY_DOMAIN:-}" ]; then
		RELAY_DOMAIN="relay.${domain}"
	else
		RELAY_DOMAIN="$(ugolok_norm_name "$RELAY_DOMAIN")"
	fi
	if [ -z "${BLOSSOM_DOMAIN:-}" ]; then
		BLOSSOM_DOMAIN="files.${domain}"
	else
		BLOSSOM_DOMAIN="$(ugolok_norm_name "$BLOSSOM_DOMAIN")"
	fi
}

ugolok_names_problem() {
	local problem
	problem="$(ugolok_domain_problem "$AGENT_DOMAIN")"
	if [ -n "$problem" ]; then
		printf '%s\n' "$problem"
		return 0
	fi
	problem="$(ugolok_domain_problem "$RELAY_DOMAIN")"
	if [ -n "$problem" ]; then
		printf '%s\n' "Имя для сообщений: ${problem}"
		return 0
	fi
	problem="$(ugolok_domain_problem "$BLOSSOM_DOMAIN")"
	if [ -n "$problem" ]; then
		printf '%s\n' "Имя для файлов: ${problem}"
		return 0
	fi
	if [ "$AGENT_DOMAIN" = "$RELAY_DOMAIN" ] || [ "$AGENT_DOMAIN" = "$BLOSSOM_DOMAIN" ] || [ "$RELAY_DOMAIN" = "$BLOSSOM_DOMAIN" ]; then
		printf '%s\n' "Три имени должны отличаться: сам сервер (${AGENT_DOMAIN}), сообщения (${RELAY_DOMAIN}) и файлы (${BLOSSOM_DOMAIN})."
		return 0
	fi
	return 0
}

# Одна A-запись на строку. В тесте UGOLK_DNS_MAP="имя=ip имя2=ip2".
# Пустой ответ — записи нет. Несколько строк — несколько адресов.
ugolok_lookup_a() {
	local name="$1" pair host value
	if [ -n "${UGOLK_DNS_MAP:-}" ]; then
		for pair in $UGOLK_DNS_MAP; do
			host="${pair%%=*}"
			value="${pair#*=}"
			if [ "$host" = "$name" ]; then
				printf '%s\n' "$value"
			fi
		done
		return 0
	fi
	if ! command -v dig >/dev/null 2>&1; then
		die "Нечем проверить DNS: нет программы dig. Поставь пакет dnsutils и запусти ту же команду ещё раз."
	fi
	dig +short +time=3 +tries=1 A "$name" @1.1.1.1 || true
}

# 0 — среди ответов есть нужный IP. CNAME пропускаем.
ugolok_a_has_ip() {
	local name="$1" ip="$2" line
	while IFS= read -r line; do
		[ -z "$line" ] && continue
		case "$line" in
			*[!0-9.]*) continue ;;
		esac
		if [ "$line" = "$ip" ]; then
			return 0
		fi
	done << EOF
$(ugolok_lookup_a "$name")
EOF
	return 1
}

ugolok_dns_actual() {
	local name="$1" line shown=""
	while IFS= read -r line; do
		[ -z "$line" ] && continue
		if [ -n "$shown" ]; then
			shown="${shown}, ${line}"
		else
			shown="$line"
		fi
	done << EOF
$(ugolok_lookup_a "$name")
EOF
	if [ -z "$shown" ]; then
		shown="записи нет"
	fi
	printf '%s\n' "$shown"
}

# Печатает пусто и возвращает 0, если три имени смотрят на IP.
# Иначе печатает, какие A-записи создать, и возвращает 1.
# Сертификат здесь не запрашивается.
ugolok_check_dns() {
	local ip="$1" bad=0 name actual
	for name in "$AGENT_DOMAIN" "$RELAY_DOMAIN" "$BLOSSOM_DOMAIN"; do
		if ! ugolok_a_has_ip "$name" "$ip"; then
			bad=1
		fi
	done
	if [ "$bad" -eq 0 ]; then
		return 0
	fi
	cat << EOF
Записи DNS ещё не смотрят на этот сервер. Установку остановил до запроса сертификата.

В панели, где куплен домен, создай три A-записи. A-запись — строка, которая говорит: это имя смотрит на этот IP. Все три должны указывать на ${ip}:

  ${AGENT_DOMAIN}    A    ${ip}
  ${RELAY_DOMAIN}    A    ${ip}
  ${BLOSSOM_DOMAIN}    A    ${ip}

Записи — DNS-only, серое облако, без прокси. Оранжевое облако подменяет адрес: имя резолвится, но не в ${ip}. Одного «домен резолвится» недостаточно. Каждое имя должно отвечать именно ${ip}.

Сейчас вижу:
  ${AGENT_DOMAIN} → $(ugolok_dns_actual "$AGENT_DOMAIN")
  ${RELAY_DOMAIN} → $(ugolok_dns_actual "$RELAY_DOMAIN")
  ${BLOSSOM_DOMAIN} → $(ugolok_dns_actual "$BLOSSOM_DOMAIN")

Подожди, пока панель применит записи (часто минуты, иногда часы), и запусти ту же команду ещё раз. Это повторная проверка, не новая установка.
EOF
	return 1
}

ugolok_parse_args() {
	while [ $# -gt 0 ]; do
		case "$1" in
			--domain|--ip|--admin-pubkey|--relay-domain|--files-domain|--blossom-domain)
				if [ $# -lt 2 ] || [ -z "${2:-}" ]; then
					die "После $1 нужно значение. Образец команды покажет --help."
				fi
				case "$1" in
					--domain) DOMAIN="$2" ;;
					--ip) PUBLIC_IP="$2" ;;
					--admin-pubkey) ADMIN_PUBKEY="$2" ;;
					--relay-domain) RELAY_DOMAIN="$2" ;;
					--files-domain|--blossom-domain) BLOSSOM_DOMAIN="$2" ;;
				esac
				shift 2
				;;
			-h|--help)
				ugolok_usage
				exit 0
				;;
			*)
				die "Не понял аргумент «$1». Запусти с --help."
				;;
		esac
	done
}

ugolok_collect_inputs() {
	DOMAIN="$(ugolok_norm_name "${DOMAIN:-}")"
	PUBLIC_IP="$(printf '%s' "${PUBLIC_IP:-${IP:-}}" | tr -d '[:space:]')"
	if [ -z "$DOMAIN" ] && [ -t 0 ]; then
		read -rp "Домен, который ты купил (например example.com, не под ugolok.tech): " DOMAIN || true
		DOMAIN="$(ugolok_norm_name "${DOMAIN:-}")"
	fi
	if [ -z "$PUBLIC_IP" ] && [ -t 0 ]; then
		local guess=""
		if command -v curl >/dev/null 2>&1; then
			guess="$(curl -fsSL --max-time 5 https://ifconfig.me 2>/dev/null || true)"
			guess="$(printf '%s' "$guess" | tr -d '[:space:]')"
		fi
		if [ -n "$guess" ]; then
			read -rp "Публичный IP этого сервера [${guess}]: " PUBLIC_IP || true
			PUBLIC_IP="$(printf '%s' "${PUBLIC_IP:-$guess}" | tr -d '[:space:]')"
		else
			read -rp "Публичный IP этого сервера (его видно в панели VPS): " PUBLIC_IP || true
			PUBLIC_IP="$(printf '%s' "${PUBLIC_IP:-}" | tr -d '[:space:]')"
		fi
	fi
	if [ -z "${ADMIN_PUBKEY:-}" ] && [ -t 0 ]; then
		read -rp "Публичный ключ из профиля Уголка, 64 символа (можно оставить пустым): " ADMIN_PUBKEY || true
	fi
	if [ -z "$DOMAIN" ] || [ -z "$PUBLIC_IP" ]; then
		ugolok_usage >&2
		die "Нужны домен и публичный IP. В команде выше подставь свои."
	fi
}

# Текст экрана после установки. code пустой — код уже был в журнале.
ugolok_success_text() {
	local code="$1" code_block
	if [ -n "$code" ]; then
		code_block="Пейринг-код (одна строка, вставь её целиком):
${code}"
	else
		code_block="Пейринг-код уже показывался при первом запуске. Та же строка в журнале:
journalctl -u ugolok-agent"
	fi
	cat << EOF
Готово.

${code_block}

Что это. Код связывает с этим сервером сборку Уголка, в которой уже есть «Свой сервер». Это не пароль.

Куда вставлять. Не открывай обычное приложение на ugolok.tech: официальный релиз пока 0.0.47, и этого сопряжения в нём нет. Настройки, раздел «Свой сервер». Вставь код и подключись.

Если открыть в браузере https://${AGENT_DOMAIN} и увидеть 404, так и задумано. Сайт Уголка на этот сервер не ставился.

Отпечаток в коде — сертификат https://${AGENT_DOMAIN} на порту 443. Сертификат порта 8443 в код не входит: клиент его не видит.

Сообщения: wss://${RELAY_DOMAIN}
Файлы: https://${BLOSSOM_DOMAIN}
Relay — чтение и запись сообщений. В приложении это список Relay-серверов, галочки «чтение» и «запись»: wss://${RELAY_DOMAIN}
Blossom — файлы и вложения. В приложении это список Blossom-серверов, затем «Сделать активным»: https://${BLOSSOM_DOMAIN}
После сопряжения «Свой сервер» клиент подставит эти адреса сам. Если не подставил — вставьте их в эти поля вручную.
Звонки идут через свой TURN. Если на сервере включён файрвол, открой 3478/tcp, 3478/udp и UDP 49152–65535.
Уведомления: https://${RELAY_DOMAIN}/push. После сопряжения приложение этой сборки само регистрируется на этом мосте.
Из IP и порта 8443 адреса собирать не нужно.
EOF
}

ugolok_find_source() {
	local dir
	if [ -n "${UGOLK_SRC:-}" ]; then
		[ -f "${UGOLK_SRC}/agent/go.mod" ] || die "В UGOLK_SRC нет кода агента: ${UGOLK_SRC}"
		printf '%s\n' "$UGOLK_SRC"
		return 0
	fi
	if [ -n "$UGOLK_SELF" ]; then
		dir="$(cd "$(dirname "$UGOLK_SELF")" && pwd)"
		if [ -f "$dir/agent/go.mod" ]; then
			printf '%s\n' "$dir"
			return 0
		fi
	fi
	dir="/opt/ugolok"
	if [ ! -f "$dir/agent/go.mod" ]; then
		local url="${UGOLK_REPO_URL:-https://github.com/devugolok/ugolok.git}"
		local ref="${UGOLK_REPO_REF:-dev}"
		log "Скачиваю код служб сервера в ${dir}. Сайт Уголка при этом не ставится."
		apt-get install -y -qq git >/dev/null
		git clone --depth 1 --branch "$ref" "$url" "$dir"
	else
		log "Код служб уже лежит в ${dir}."
	fi
	printf '%s\n' "$dir"
}

# NAY-147. Порог до apt и до образов. Это не норма продукта.
# Память: остановиться, если MemTotal не больше 524288 КиБ (512 МиБ).
# 512 МиБ — потолок одного Blossom в scripts/blossom-s3-acceptance.sh
# (контейнер -m 512m, файл 300 МБ, проверка «пик < 512»). Вся машина
# такого размера не вмещает остальной стек. 4 ГБ острова сюда не подставлены.
# Остров не измерялся.
#
# Диск, КиБ: 1859795. Сумма замера 05.12.2026, округление вверх до КиБ.
# Уникальные слои linux/amd64, сжатый блоб и распакованный tar (gzip -l):
# relay 1.0.1, blossom 1.2.1, alpine 3.20, coturn 4.6.3, ntfy v2.28.0,
# caddy:latest sha256:fc9cbc100585871d18d4e451cca7021785c90a7006087427ae5ceb3e4efe6424,
# golang:1.26-alpine sha256:f496f8c537ed506626ee1a6913afb32c45068a48697163c088f604cc775a0c38.
# Одинаковый блоб один раз. Сжатые 300893925 байт, распакованные 831088128.
# Go 1.26.5 linux-amd64: архив 66879095 и каталог 244699648, оба есть в момент распаковки.
# Docker, самый большой из свежих наборов jammy/noble/bookworm/trixie (jammy):
# установленные пакеты 343570 КиБ и deb 83367040 байт, вместе 435182720.
# Пакеты: containerd.io, docker-ce, docker-ce-cli, docker-buildx-plugin, docker-compose-plugin.
# Репозиторий depth 1 ветки dev: du 25084 КиБ.
# Нет в сумме: apt curl, ca-certificates, python3, dnsutils, openssl, git
# и слой готового моста. Образ моста не опубликован, при сборке берётся уже посчитанный golang.
# Число ядер не проверяется: образы на VPS не собираются, замера «одного ядра мало» нет.
ugolok_min_mem_kib() { printf '%s\n' 524288; }
ugolok_min_disk_kib() { printf '%s\n' 1859795; }

ugolok_mem_total_kb() {
	local kb
	if [ -n "${UGOLK_MEM_TOTAL_KB:-}" ]; then
		printf '%s\n' "$UGOLK_MEM_TOTAL_KB"
		return 0
	fi
	if [ ! -r /proc/meminfo ]; then
		return 1
	fi
	kb="$(awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo)"
	if [ -z "$kb" ]; then
		return 1
	fi
	printf '%s\n' "$kb"
}

# Самый тесный из каталогов, куда установка пишет. В тесте — UGOLK_DISK_FREE_KB.
ugolok_disk_free_kb() {
	local path paths="" line min=""
	if [ -n "${UGOLK_DISK_FREE_KB:-}" ]; then
		printf '%s\n' "$UGOLK_DISK_FREE_KB"
		return 0
	fi
	for path in / /var /usr /tmp /opt; do
		if [ -d "$path" ]; then
			paths="${paths} ${path}"
		fi
	done
	if [ -z "$paths" ]; then
		return 1
	fi
	while IFS= read -r line; do
		case "$line" in
			''|*[!0-9]*) continue ;;
		esac
		if [ -z "$min" ] || [ "$line" -lt "$min" ]; then
			min="$line"
		fi
	done << EOF
$(df -Pk $paths 2>/dev/null | awk 'NR>1 {print $4}')
EOF
	if [ -z "$min" ]; then
		return 1
	fi
	printf '%s\n' "$min"
}

# Пусто, если памяти больше 512 МиБ и диск вмещает замер. Иначе текст и стоп.
ugolok_host_problem() {
	local mem="" disk="" min_mem min_disk bad=""
	min_mem="$(ugolok_min_mem_kib)"
	min_disk="$(ugolok_min_disk_kib)"
	if ! mem="$(ugolok_mem_total_kb)"; then
		printf '%s\n' "Не прочитал память (MemTotal в /proc/meminfo). Установку не начинаю."
		return 0
	fi
	if ! disk="$(ugolok_disk_free_kb)"; then
		printf '%s\n' "Не прочитал свободное место на диске. Установку не начинаю."
		return 0
	fi
	case "$mem" in
		''|*[!0-9]*)
			printf '%s\n' "Не понял объём памяти «${mem}». Установку не начинаю."
			return 0
			;;
	esac
	case "$disk" in
		''|*[!0-9]*)
			printf '%s\n' "Не понял свободное место «${disk}». Установку не начинаю."
			return 0
			;;
	esac
	if [ "$mem" -le "$min_mem" ]; then
		bad=1
	fi
	if [ "$disk" -lt "$min_disk" ]; then
		bad=1
	fi
	if [ -z "$bad" ]; then
		return 0
	fi
	cat << EOF
Установку остановил до пакетов и до скачивания образов.

Память MemTotal: ${mem} КиБ. Нужно больше ${min_mem} КиБ (512 МиБ). Это потолок одного Blossom в приёмочном прогоне файла 300 МБ, не норма продукта и не размер острова. Машина не больше этого не вмещает relay, coturn, Caddy, ntfy, мост, агент и Docker.

Свободно на самом тесном диске: ${disk} КиБ. Нужно не меньше ${min_disk} КиБ. Цифра — сумма замера 05.12.2026: уникальные слои образов, Go 1.26.5, пакеты Docker и копия репозитория. Это размер файлов, не обещание, сколько переписки влезет.

Число ядер не проверяю: готовые образы на этой машине не собираются.
EOF
}

ugolok_require_os() {
	if ! command -v apt-get >/dev/null 2>&1; then
		die "Нужна система Ubuntu или Debian. На этой машине нет apt-get."
	fi
	if [ "$(uname -m)" != "x86_64" ]; then
		die "Нужен обычный 64-битный сервер (amd64). Сейчас процессор: $(uname -m)."
	fi
}

ugolok_install_packages() {
	log "Ставлю программы, без которых не проверить DNS и не запустить Docker..."
	apt-get update -qq
	apt-get install -y -qq curl ca-certificates python3 dnsutils openssl >/dev/null
}

ugolok_install_docker() {
	if ! docker compose version >/dev/null 2>&1; then
		log "Ставлю Docker..."
		curl -fsSL https://get.docker.com | sh
		systemctl enable --now docker
	else
		log "Docker уже есть."
	fi
}

ugolok_install_go() {
	local go_version="1.26.5"
	if ! command -v go >/dev/null 2>&1; then
		log "Ставлю Go ${go_version}, чтобы собрать службу управления..."
		curl -fsSL "https://go.dev/dl/go${go_version}.linux-amd64.tar.gz" -o /tmp/go.tar.gz
		rm -rf /usr/local/go
		tar -C /usr/local -xzf /tmp/go.tar.gz
		rm -f /tmp/go.tar.gz
		ln -sf /usr/local/go/bin/go /usr/local/bin/go
		ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt
	else
		log "Go уже есть ($(go version))."
	fi
}

# systemd-run не задаёт HOME. Без HOME и без GOCACHE go build
# останавливается: GOCACHE is not defined and $HOME is not defined.
ugolok_prepare_go_env() {
	if [ -z "${HOME:-}" ] || [ ! -d "${HOME}" ]; then
		if [ "$(id -u)" -eq 0 ] && [ -d /root ] && [ -w /root ]; then
			export HOME=/root
		else
			export HOME="${TMPDIR:-/tmp}"
		fi
	fi
	if [ -n "${HOME%/}" ]; then
		HOME="${HOME%/}"
	fi
	export HOME
	if [ -z "${GOCACHE:-}" ]; then
		export GOCACHE="${HOME}/.cache/go-build"
	fi
	mkdir -p "$GOCACHE"
}

ugolok_systemctl() {
	command systemctl "$@"
}

ugolok_journalctl() {
	command journalctl "$@"
}

# 0, если строка прослушивания относится к этому запуску и порт уже принимает соединения.
ugolok_listen_ready() {
	local inv="$1" journal="$2" port_open="$3"
	[ -n "$inv" ] || return 1
	[ "$port_open" = "1" ] || return 1
	printf '%s\n' "$journal" | grep -q "агент слушает"
}

ugolok_port_is_open() {
	local port="$1"
	if command -v timeout >/dev/null 2>&1; then
		timeout 1 bash -c "echo >/dev/tcp/127.0.0.1/${port}" >/dev/null 2>&1
		return
	fi
	bash -c "echo >/dev/tcp/127.0.0.1/${port}" >/dev/null 2>&1
}

ugolok_write_unit() {
	local src="$1" unit="/etc/systemd/system/ugolok-agent.service"
	cat > "$unit" << EOF
[Unit]
Description=Ugolok self-hosted agent
After=network-online.target docker.service
Wants=network-online.target
Requires=docker.service

[Service]
Type=simple
ExecStart=/usr/local/bin/ugolok-agent \\
	--state-dir=${src}/agent/state \\
	--port=8443 \\
	--public-port=443 \\
	--host=${AGENT_DOMAIN} \\
	--compose-dir=${src}/agent/compose \\
	--relay-domain=${RELAY_DOMAIN} \\
	--blossom-domain=${BLOSSOM_DOMAIN} \\
	--turn-external-ip=${PUBLIC_IP}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
}

ugolok_setup_push() {
	local compose="$1/agent/compose"
	export RELAY_DOMAIN BLOSSOM_DOMAIN AGENT_DOMAIN
	log "Готовлю уведомления: ntfy и свой push-мост (https://${RELAY_DOMAIN}/push)."
	RELAY_DOMAIN="$RELAY_DOMAIN" BLOSSOM_DOMAIN="$BLOSSOM_DOMAIN" COMPOSE_DIR="$compose" \
		bash "$compose/setup-push.sh"
}

ugolok_pull_images() {
	local compose="$1/agent/compose"
	export RELAY_DOMAIN BLOSSOM_DOMAIN AGENT_DOMAIN
	# setup-push.sh создаёт env-файлы до того, как compose читает весь файл.
	ugolok_setup_push "$1"
	log "Скачиваю готовые образы сообщений и файлов. На этой машине они не собираются."
	docker compose -f "$compose/docker-compose.yml" --project-directory "$compose" pull relay blossom
}

# 120 раз по 3 секунды. Агент сначала ждёт сертификат на 443 (до 3 минут)
# и только потом пишет «агент слушает». Короткий цикл обрывал установку
# раньше, чем код успевал получить нужный отпечаток.
# Журнал только этого запуска: старая строка «агент слушает» не считается.
# «Готово» — когда порт уже принимает соединения.
ugolok_wait_listen() {
	local i=0 inv="" journal="" port_open=0 port
	port="${UGOLK_AGENT_PORT:-8443}"
	while [ "$i" -lt 120 ]; do
		i=$((i + 1))
		if ugolok_systemctl is-active --quiet ugolok-agent; then
			inv="$(ugolok_systemctl show -p InvocationID --value ugolok-agent 2>/dev/null | tr -d '[:space:]' || true)"
			journal=""
			if [ -n "$inv" ]; then
				# Весь журнал нельзя: старая строка «агент слушает» есть ещё до этого запуска.
				journal="$(ugolok_journalctl -u ugolok-agent "_SYSTEMD_INVOCATION_ID=${inv}" -o cat --no-pager 2>/dev/null || true)"
			fi
			if ugolok_port_is_open "$port"; then
				port_open=1
			else
				port_open=0
			fi
			if ugolok_listen_ready "$inv" "$journal" "$port_open"; then
				return 0
			fi
		fi
		if [ $((i % 10)) -eq 0 ]; then
			log "Жду службу и сертификат на порту 443, чтобы отпечаток в коде был не от порта 8443."
		fi
		sleep "${UGOLK_WAIT_SLEEP:-3}"
	done
	return 1
}

# Последний код в журнале. Повторный первый запуск пишет новый токен,
# а старая строка выше остаётся. Берём нижнюю.
ugolok_pairing_from_text() {
	awk '
		/Пейринг-код/ { grab=1; next }
		grab && $0 !~ /^=/ && $0 !~ /^\[/ && length($0) > 20 { code=$0; grab=0 }
		END { if (code != "") print code }
	'
}

ugolok_pairing_from_journal() {
	journalctl -u ugolok-agent -o cat --no-pager | ugolok_pairing_from_text
}

# 64 hex из вывода openssl dgst. Регистр не важен.
ugolok_sha256_hex() {
	printf '%s\n' "$1" | tr '[:upper:]' '[:lower:]' | grep -Eo '[0-9a-f]{64}' | head -n 1 || true
}

# SHA-256 листа, который Caddy показывает на 127.0.0.1:443 для AGENT_DOMAIN.
# Это тот же лист, что у клиента на https://домен:443. Проверка цепочки
# обязательна: временный самоподписанный ответ сюда не подходит.
# UGOLK_PUBLIC_FINGERPRINT — подмена для теста, без сети.
ugolok_public_leaf_fingerprint() {
	local hex=""
	if [ -n "${UGOLK_PUBLIC_FINGERPRINT:-}" ]; then
		hex="$(ugolok_sha256_hex "$UGOLK_PUBLIC_FINGERPRINT")"
		if printf '%s' "$hex" | grep -Eq '^[0-9a-f]{64}$'; then
			printf '%s\n' "$hex"
			return 0
		fi
		return 1
	fi
	local host="${AGENT_DOMAIN:?}" i=0 tmp dgst
	while [ "$i" -lt 20 ]; do
		i=$((i + 1))
		tmp="$(mktemp)"
		hex=""
		if echo | openssl s_client -connect 127.0.0.1:443 -servername "$host" -verify_return_error >"$tmp" 2>/dev/null; then
			if dgst="$(openssl x509 -in "$tmp" -outform DER | openssl dgst -sha256)"; then
				hex="$(ugolok_sha256_hex "$dgst")"
			fi
		fi
		rm -f "$tmp"
		if printf '%s' "$hex" | grep -Eq '^[0-9a-f]{64}$'; then
			printf '%s\n' "$hex"
			return 0
		fi
		sleep 3
	done
	return 1
}

# Меняет только fingerprint. host, port и token остаются из журнала.
ugolok_rewrite_pairing_fingerprint() {
	local code="$1" fp="$2"
	if ! printf '%s' "$fp" | grep -Eq '^[0-9a-f]{64}$'; then
		printf '%s\n' "Отпечаток сертификата на порту 443 не похож на SHA256." >&2
		return 1
	fi
	python3 - "$code" "$fp" << 'PY'
import base64, json, sys
code, fp = sys.argv[1].strip(), sys.argv[2].strip()
pad = "=" * ((4 - len(code) % 4) % 4)
try:
    raw = base64.urlsafe_b64decode(code + pad)
    data = json.loads(raw)
except Exception:
    sys.stderr.write("Пейринг-код из журнала не разбирается, подменить отпечаток нельзя.\n")
    sys.exit(1)
if not isinstance(data, dict) or not data.get("host") or not data.get("token"):
    sys.stderr.write("Пейринг-код из журнала без host или token.\n")
    sys.exit(1)
data["fingerprint"] = fp
body = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
sys.stdout.write(base64.urlsafe_b64encode(body).decode().rstrip("="))
sys.stdout.write("\n")
PY
}

# Код, который можно вставлять в приложение: отпечаток порта 443, не 8443.
ugolok_pairing_use_public_cert() {
	local code="$1" fp
	log "Беру отпечаток сертификата ${AGENT_DOMAIN}:443. В код не кладу самоподписанный сертификат порта 8443."
	if ! fp="$(ugolok_public_leaf_fingerprint)"; then
		printf '%s\n' "Не дождался обычного сертификата на ${AGENT_DOMAIN}:443. Код с отпечатком порта 8443 не печатаю: с ним сопряжение не проходит." >&2
		return 1
	fi
	ugolok_rewrite_pairing_fingerprint "$code" "$fp"
}

ugolok_main() {
	# Подсказка в самом скрипте — для тех, кто запустил файл и пароль спросит sudo.
	# В одной команде та же фраза стоит ещё и до sudo.
	log "Если система спросит пароль — это пароль sudo на этой машине, не пароль Уголка."
	log "Нужен свой домен, не из зоны ugolok.tech. Сценарий «только IP» не сделан."
	ugolok_parse_args "$@"
	ugolok_collect_inputs
	ugolok_apply_names "$DOMAIN"
	local problem
	problem="$(ugolok_names_problem)"
	if [ -n "$problem" ]; then
		die "$problem"
	fi
	problem="$(ugolok_public_ip_problem "$PUBLIC_IP")"
	if [ -n "$problem" ]; then
		die "$problem"
	fi
	if ! ADMIN_PUBKEY="$(normalize_admin_pubkey "${ADMIN_PUBKEY:-}")"; then
		die "Это не публичный ключ. Нужны 64 символа из профиля Уголка, блок «Ваш идентификатор». Приватный ключ и пароль вводить нельзя. Можно запустить без ключа и добавить его позже."
	fi
	if [ "$(id -u)" -ne 0 ]; then
		die "Нужны права администратора этой машины. Запусти ту же команду через sudo. Пароль — от сервера, не от Уголка."
	fi
	ugolok_require_os
	problem="$(ugolok_host_problem)"
	if [ -n "$problem" ]; then
		die "$problem"
	fi
	ugolok_install_packages
	if ! ugolok_check_dns "$PUBLIC_IP"; then
		exit 1
	fi
	log "DNS смотрит на ${PUBLIC_IP}. Запрашивать сертификат можно."
	ugolok_install_docker
	ugolok_install_go
	local src
	src="$(ugolok_find_source)"
	log "Собираю службу управления..."
	ugolok_prepare_go_env
	(cd "$src/agent" && go build -o /usr/local/bin/ugolok-agent ./cmd/agent)
	local instance="${INSTANCE_CONFIG:-$src/agent/state/instance-config.json}"
	if [ -z "$ADMIN_PUBKEY" ] && [ -f "$instance" ]; then
		ADMIN_PUBKEY="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1], encoding="utf-8")); print(d.get("adminPubkey") or "") if isinstance(d, dict) else ""' "$instance" 2>/dev/null || true)"
		if ! ADMIN_PUBKEY="$(normalize_admin_pubkey "${ADMIN_PUBKEY:-}")"; then
			ADMIN_PUBKEY=""
		fi
	fi
	if [ -n "$ADMIN_PUBKEY" ]; then
		write_admin_pubkey "$instance" "$ADMIN_PUBKEY"
	fi
	ugolok_pull_images "$src"
	log "Запускаю службу..."
	ugolok_write_unit "$src"
	systemctl daemon-reload
	systemctl enable ugolok-agent
	systemctl restart ugolok-agent
	if ! ugolok_wait_listen; then
		local code_failed
		code_failed="$(ugolok_pairing_from_journal || true)"
		if [ -n "$code_failed" ]; then
			printf '%s\n' "Пейринг-код успел появиться в журнале, но служба не осталась запущенной:" >&2
			printf '%s\n' "$code_failed" >&2
		fi
		printf '%s\n' "Служба не осталась запущенной. Сертификат или контейнер могли не подняться. Последние строки журнала:" >&2
		journalctl -u ugolok-agent -n 60 --no-pager >&2 || true
		exit 1
	fi
	local code
	code="$(ugolok_pairing_from_journal || true)"
	if [ -n "$code" ]; then
		code="$(ugolok_pairing_use_public_cert "$code")" || exit 1
	fi
	ugolok_success_text "$code"
	if [ -n "$ADMIN_PUBKEY" ]; then
		log "Канал «Уголок: проблемы и решения» появится, когда этот человек войдёт в приложение. Pubkey записан в конфиг инстанса (${instance}). Приватный ключ на сервер не записывался."
	else
		log "Pubkey администратора не задан. Канал «Уголок: проблемы и решения» не появится, пока в конфиге инстанса нет adminPubkey."
	fi
}

if [ "${UGOLK_INSTALL_LIB:-}" = "1" ]; then
	return 0 2>/dev/null || exit 0
fi
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	ugolok_main "$@"
fi
