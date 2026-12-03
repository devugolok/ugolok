#!/usr/bin/env bash
# Проверка размера dist/index.html после сборки. Общий шаг: ci-check.sh
# (на хосте с Node) и deploy-env.sh (на хосте, ПОСЛЕ выхода из контейнера
# сборки — на VPS самого Node нет, только gzip/wc, которые есть везде).
set -euo pipefail

# 2000 КБ gzip (решение Андрея 2026-11-03: notify-webhook — панель вебхука и её i18n дали +~36 КБ,
# сборка 1 373 932 > 1320 КБ; лимит поднят сразу с запасом). Ранее 1320 КБ (было 1304: подписанный config, failover relay и диагностика дали +~18 КБ, 2026-10-28).
# Размер зависит от реализации gzip: на VPS (деплой) GNU gzip даёт на ~2 КБ больше, чем BSD gzip на macOS —
# проверяйте на Linux/в контейнере, а не только на Mac.
LIMIT_BYTES=2048000

if [ ! -f dist/index.html ]; then
  echo "check-dist-size: dist/index.html не существует" >&2
  exit 1
fi

SIZE=$(gzip -c dist/index.html | wc -c | tr -d ' ')
echo "gzip index.html: $SIZE bytes"

if [ "$SIZE" -gt "$LIMIT_BYTES" ]; then
  echo "Размер файла index.html превышает 2000 KB" >&2
  exit 1
fi
