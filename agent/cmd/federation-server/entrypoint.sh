#!/bin/sh
# Каталоги томов создаёт root, процесс пишет от пользователя strfry.
set -e
mkdir -p /app/federation /app/fed-spool
chown strfry:strfry /app/federation /app/fed-spool
exec su-exec strfry /usr/local/bin/federation-server
