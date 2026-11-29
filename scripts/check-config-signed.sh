#!/usr/bin/env bash
# Проверки подписанного config для CI (вызывается из ci-check.sh; см. docs/config.md, «Подписанный конфиг»):
#  1) в отслеживаемых файлах нет приватных ключей (подпись делает владелец у себя, ключи в репозиторий не попадают);
#  2) каждый закоммиченный deploy/config.*.signed.json проходит проверку (подпись, audience, совпадение с шаблоном)
#     и не истекает раньше чем через 3 суток (за 14 суток — предупреждение: пора перевыпустить подпись);
#  3) информационная строка, если вшиты только заглушки ключей (подписанный слой выключен).
# Переменные: SIGN_CONFIG_ROOT — корень репозитория (для тестов).
set -euo pipefail

ROOT="${SIGN_CONFIG_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$ROOT"
fail=0

if git rev-parse --git-dir >/dev/null 2>&1; then
	leaks="$(git grep -l -E 'BEGIN (ENCRYPTED |EC |RSA |OPENSSH )?PRIVATE KEY' -- . ':!tests' ':!scripts/sign-config.mjs' ':!scripts/check-config-signed.sh' ':!scripts/ci-check.sh' ':!docs' || true)"
	if [ -n "$leaks" ]; then
		echo "check-config-signed: ПРИВАТНЫЙ КЛЮЧ в репозитории:" >&2
		echo "$leaks" >&2
		fail=1
	fi
	keyfiles="$(git ls-files | grep -E '(\.key\.pem$|ugolok-config-.*\.key)' || true)"
	if [ -n "$keyfiles" ]; then
		echo "check-config-signed: файлы похожи на приватные ключи подписи:" >&2
		echo "$keyfiles" >&2
		fail=1
	fi
fi

shopt -s nullglob
signed_files=(deploy/config.*.signed.json)
for f in "${signed_files[@]+"${signed_files[@]}"}"; do
	name="${f#deploy/config.}"
	name="${name%.signed.json}"
	case "$name" in
		test) aud=test.ugolok.tech; match=(--match "deploy/config.test.json") ;;
		prod) aud=ugolok.tech; match=(--match "deploy/config.prod.json") ;;
		native-prod) aud=ugolok.tech; match=() ;;
		*) echo "check-config-signed: не знаю audience для $f — пропускаю" >&2; continue ;;
	esac
	rc=0
	node scripts/sign-config.mjs verify "$f" --audience "$aud" "${match[@]+"${match[@]}"}" || rc=$?
	if [ "$rc" != 0 ]; then
		echo "check-config-signed: $f не годен (код $rc)" >&2
		fail=1
	fi
done

if [ "${#signed_files[@]}" = 0 ]; then
	echo "check-config-signed: подписанных config в репозитории нет (подписанный слой не задействован) — ок"
fi
if ! grep -q '"pub"' deploy/config-keys.json 2>/dev/null || ! node -e '
const k=JSON.parse(require("fs").readFileSync("deploy/config-keys.json","utf8")).keys||[];
process.exit(k.some(x=>!x.placeholder)?0:1)'; then
	echo "check-config-signed: в deploy/config-keys.json только заглушки ключей — подписанный слой выключен, клиент читает плоский config.json"
fi

exit "$fail"
