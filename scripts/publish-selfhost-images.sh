#!/usr/bin/env bash
# Публикация образов селфхоста в ghcr.io/devugolok.
#
# Реестр: публичный GHCR аккаунта github.com/devugolok/ugolok. Учётки Docker Hub
# devugolok нет. Приватный git.ugolok.tech селфхостер не использует.
# Теги и ревизия strfry — agent/compose/selfhost-images.json. Обновление образа
# начинается со смены этих строк, не с тега latest.
#
#   scripts/publish-selfhost-images.sh relay
#   scripts/publish-selfhost-images.sh blossom
#   scripts/publish-selfhost-images.sh all
#
# relay: собрать linux/amd64 из agent/compose/relay.Dockerfile и запиненной
# ревизии strfry, затем docker push. На машине меньше 6 ГБ RAM сборка не
# стартует — это как раз удар, из-за которого VPS с 4 ГБ переставал отвечать.
# blossom: не собирать форк заново. Перевесить уже собранный приватный тег
# того же номера на публичное имя. Для этого docker уже залогинен в
# git.ugolok.tech. В обоих случаях docker уже залогинен в ghcr.io.
# Токены скрипт не читает и не печатает.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PIN="$ROOT/agent/compose/selfhost-images.json"
MODE="${1:-all}"

if [ ! -f "$PIN" ]; then
	echo "publish-selfhost-images: нет $PIN" >&2
	exit 1
fi

case "$MODE" in
	relay|blossom|all) ;;
	*)
		echo "publish-selfhost-images: режим relay, blossom или all" >&2
		exit 1
		;;
esac

read_field() {
	python3 - "$PIN" "$1" << 'PY'
import json, sys
pin = json.load(open(sys.argv[1], encoding="utf-8"))
section, key = sys.argv[2].split(".", 1)
value = pin[section][key]
if not isinstance(value, str) or not value:
    raise SystemExit("пустое поле " + sys.argv[2])
sys.stdout.write(value)
PY
}

require_build_ram() {
	if [ "$(uname -s)" != "Linux" ]; then
		return 0
	fi
	local mem_kb
	mem_kb="$(awk '/MemTotal/ {print $2}' /proc/meminfo)"
	if [ "${mem_kb:-0}" -lt 6000000 ]; then
		echo "publish-selfhost-images: для сборки strfry нужно хотя бы 6 ГБ RAM (сейчас ${mem_kb:-0} КБ). На VPS селфхоста этот скрипт не запускают." >&2
		exit 1
	fi
}

publish_relay() {
	local image repo rev dockerfile src got
	image="$(read_field relay.image)"
	repo="$(read_field relay.strfryRepo)"
	rev="$(read_field relay.strfryRev)"
	dockerfile="$ROOT/$(read_field relay.dockerfile)"
	case "$image" in
		ghcr.io/devugolok/ugolok-relay:[0-9]*) ;;
		*)
			echo "publish-selfhost-images: relay.image должен быть ghcr.io/devugolok/ugolok-relay:<тег>, не latest" >&2
			exit 1
			;;
	esac
	case "$image" in
		*:latest|*:latest@*)
			echo "publish-selfhost-images: тег latest запрещён" >&2
			exit 1
			;;
	esac
	if [ ! -f "$dockerfile" ]; then
		echo "publish-selfhost-images: нет $dockerfile" >&2
		exit 1
	fi
	require_build_ram
	src="$(mktemp -d)"
	# Путь подставляется сразу: src локальный и к EXIT уже не виден.
	trap "rm -rf $(printf '%q' "$src")" EXIT
	git clone "$repo" "$src/strfry"
	git -C "$src/strfry" checkout --detach "$rev"
	git -C "$src/strfry" submodule update --init
	got="$(git -C "$src/strfry" rev-parse HEAD)"
	if [ "$got" != "$rev" ]; then
		echo "publish-selfhost-images: ревизия $got не совпала с $rev" >&2
		exit 1
	fi
	# provenance/sbom по умолчанию у buildx. GHCR с GITHUB_TOKEN отвечает
	# «denied» на такой манифест, хотя слои уже залиты. Тег без них пушится.
	DOCKER_BUILDKIT=1 BUILDX_NO_DEFAULT_ATTESTATIONS=1 docker build \
		--provenance=false \
		--platform linux/amd64 \
		-f "$dockerfile" \
		--build-arg "STRFRY_REV=$rev" \
		-t "$image" \
		"$src/strfry"
	docker push "$image"
	echo "publish-selfhost-images: $image (strfry $rev)"
}

publish_blossom() {
	local image private
	image="$(read_field blossom.image)"
	private="$(read_field blossom.privateImage)"
	case "$image" in
		ghcr.io/devugolok/ugolok-blossom:[0-9]*) ;;
		*)
			echo "publish-selfhost-images: blossom.image должен быть ghcr.io/devugolok/ugolok-blossom:<тег>, не latest" >&2
			exit 1
			;;
	esac
	case "$image" in
		*:latest|*:latest@*)
			echo "publish-selfhost-images: тег latest запрещён" >&2
			exit 1
			;;
	esac
	# Номер тега публичного образа совпадает с приватным. Содержимое не пересобираем.
	local public_tag private_tag
	public_tag="${image##*:}"
	private_tag="${private##*:}"
	if [ "$public_tag" != "$private_tag" ]; then
		echo "publish-selfhost-images: теги не совпали ($public_tag и $private_tag)" >&2
		exit 1
	fi
	docker pull --platform linux/amd64 "$private"
	docker tag "$private" "$image"
	docker push "$image"
	echo "publish-selfhost-images: $image (из $private)"
}

if [ "$MODE" = "relay" ] || [ "$MODE" = "all" ]; then
	publish_relay
fi
if [ "$MODE" = "blossom" ] || [ "$MODE" = "all" ]; then
	publish_blossom
fi
