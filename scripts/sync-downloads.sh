#!/usr/bin/env bash
# Экран «Скачать» (2026-10-10). Выкладывает пакеты последнего релиза на свой
# домен: https://ugolok.tech/dl/… (Caddy, deploy/caddy/prod.caddy).
#
# Зачем не ссылки на Forgejo: релизы там закрыты для анонимов (API и страница
# релизов требуют входа), а посетитель сайта входа в Forgejo не имеет. Пишет в
# /var/www/ugolok/dl: туда ugolok пишет без sudo (группа caddy), а
# deploy-env.sh исключает /dl/ из своего rsync --delete. Зачем cron, а не шаг
# деплоя: порядок релиза dev→main→prod→тег — пакеты собираются CI уже ПОСЛЕ
# выкладки prod. Cron пользователя ugolok, не systemd-таймер — ставится без
# root (deploy/island/README.md, «Пакеты для экрана «Скачать»»).
#
# Читает базу Forgejo ТОЛЬКО на чтение (sqlite3 -readonly) и файлы вложений —
# без токенов. Копирует пакеты под понятными именами с версией и пишет
# latest.json (версия, размеры, SHA-256), который читает экран «Скачать».
# Повторный запуск без нового релиза ничего не делает.
#
# Переменные: FORGEJO_DATA (/var/lib/forgejo/gitea), DOWNLOADS_DIR
# (/var/www/ugolok/dl), FORGEJO_OWNER (naysy), FORGEJO_REPO (ugolok).
set -euo pipefail

FORGEJO_DATA="${FORGEJO_DATA:-/var/lib/forgejo/gitea}"
DST="${DOWNLOADS_DIR:-/var/www/ugolok/dl}"
OWNER="${FORGEJO_OWNER:-naysy}"
REPO="${FORGEJO_REPO:-ugolok}"
DB="$FORGEJO_DATA/gitea.db"
ATT="$FORGEJO_DATA/attachments"

q() { sqlite3 -readonly -separator $'\t' "$DB" "$1"; }

# Имя репозитория/владельца — из переменных оператора, не из сети, но всё
# равно не подставляем в SQL ничего, кроме [a-z0-9_.-].
[[ "$OWNER$REPO" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "sync-downloads: странное имя репозитория" >&2; exit 1; }

REPO_ID=$(q "select id from repository where lower(owner_name)=lower('$OWNER') and lower_name=lower('$REPO')")
[[ -n "$REPO_ID" ]] || { echo "sync-downloads: репозиторий $OWNER/$REPO не найден" >&2; exit 1; }

IFS=$'\t' read -r REL_ID TAG CREATED < <(q "select id, tag_name, created_unix from release where repo_id=$REPO_ID and is_draft=0 and is_prerelease=0 and is_tag=0 order by created_unix desc limit 1") || true
[[ -n "${REL_ID:-}" ]] || { echo "sync-downloads: опубликованных релизов нет" >&2; exit 0; }
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "sync-downloads: неожиданный тег $TAG" >&2; exit 1; }
VERSION="${TAG#v}"

mkdir -p "$DST"
if [[ -f "$DST/latest.json" ]] && jq -e --arg t "$TAG" '.tag == $t' "$DST/latest.json" >/dev/null 2>&1; then
	exit 0
fi

# ключ в latest.json | шаблон имени вложения (после "$TAG-") | имя на сайте
PLATFORMS=(
	"android|android-*.apk|ugolok-$VERSION-android.apk"
	"windows|windows-*.exe|ugolok-$VERSION-windows-setup.exe"
	"macos|macos-*.dmg|ugolok-$VERSION-macos-apple-silicon.dmg"
	"linuxAppImage|linux-*.AppImage|ugolok-$VERSION-linux-x86_64.AppImage"
	"linuxDeb|linux-*.deb|ugolok-$VERSION-linux-amd64.deb"
)

TMP=$(mktemp -d "$DST/.sync.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

FILES_JSON='{}'
while IFS=$'\t' read -r UUID NAME; do
	for entry in "${PLATFORMS[@]}"; do
		IFS='|' read -r KEY PATTERN OUT <<<"$entry"
		# shellcheck disable=SC2053 — шаблон намеренно без кавычек (glob)
		[[ "$NAME" == "$TAG-"$PATTERN ]] || continue
		[[ "$UUID" =~ ^[0-9a-f-]{36}$ ]] || continue
		SRC="$ATT/${UUID:0:1}/${UUID:1:1}/$UUID"
		[[ -f "$SRC" ]] || { echo "sync-downloads: нет файла вложения $NAME" >&2; continue; }
		cp "$SRC" "$TMP/$OUT"
		chmod 644 "$TMP/$OUT"
		SIZE=$(stat -c %s "$TMP/$OUT")
		SHA=$(sha256sum "$TMP/$OUT" | cut -d' ' -f1)
		FILES_JSON=$(jq -c --arg k "$KEY" --arg f "$OUT" --argjson s "$SIZE" --arg h "$SHA" '.[$k] = {file: $f, size: $s, sha256: $h}' <<<"$FILES_JSON")
	done
done < <(q "select uuid, name from attachment where release_id=$REL_ID")

if [[ "$FILES_JSON" == '{}' ]]; then
	# Релиз создан, но CI ещё грузит пакеты — следующий проход cron.
	echo "sync-downloads: в $TAG пока нет пакетов" >&2
	exit 0
fi

jq -n --arg v "$VERSION" --arg t "$TAG" --argjson c "$CREATED" --argjson f "$FILES_JSON" \
	'{version: $v, tag: $t, releasedAt: ($c | todate), files: $f}' >"$TMP/latest.json"
chmod 644 "$TMP/latest.json"

# Сначала сами файлы, потом latest.json — страница никогда не увидит ссылку
# на ещё не скопированный файл. Старые версии удаляем после переключения.
for f in "$TMP"/ugolok-*; do mv -f "$f" "$DST/"; done
mv -f "$TMP/latest.json" "$DST/latest.json"
KEEP=$(jq -r '.files[].file' "$DST/latest.json")
for f in "$DST"/ugolok-*; do
	[[ -e "$f" ]] || continue
	grep -qxF "$(basename "$f")" <<<"$KEEP" || rm -f "$f"
done
echo "sync-downloads: выложен $TAG ($(jq -r '.files | keys | join(", ")' "$DST/latest.json"))"
