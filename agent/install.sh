#!/usr/bin/env bash
# Тот же установщик, что install-ugolok.sh в корне репозитория.
# Оставлен, чтобы старая команда из чекаута не вела на вторую установку.
# setup-push.sh запускает ugolok_main из install-ugolok.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
source "$ROOT/install-ugolok.sh"
if [ "${UGOLK_INSTALL_LIB:-}" = "1" ]; then
	return 0 2>/dev/null || exit 0
fi
ugolok_main "$@"
