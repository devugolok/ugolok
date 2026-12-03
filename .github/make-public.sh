#!/usr/bin/env bash
# Делает контейнерный пакет публичным и проверяет анонимный pull манифеста.
# Токены не печатает. Аргументы: имя пакета и тег.
set -euo pipefail

name="$1"
tag="$2"
token="${GITHUB_TOKEN:?}"

try_put() {
	local url="$1"
	local code
	code="$(curl -s -o /tmp/vis-body.txt -w "%{http_code}" -X PUT \
		-H "Accept: application/vnd.github+json" \
		-H "Authorization: Bearer ${token}" \
		-H "X-GitHub-Api-Version: 2022-11-28" \
		"$url" \
		-d '{"visibility":"public"}')"
	echo "PUT $code"
	if [ "$code" != "204" ] && [ "$code" != "200" ]; then
		# Тело ошибки API, без заголовков запроса.
		python3 -c 'import pathlib; t=pathlib.Path("/tmp/vis-body.txt").read_text()[:500]; print(t)'
	fi
}

try_put "https://api.github.com/user/packages/container/${name}/visibility"
try_put "https://api.github.com/users/devugolok/packages/container/${name}/visibility"

python3 - "$name" "$tag" << 'PY'
import json, sys, urllib.error, urllib.request
name, tag = sys.argv[1], sys.argv[2]
scope = f"repository:devugolok/{name}:pull"
with urllib.request.urlopen(f"https://ghcr.io/token?service=ghcr.io&scope={scope}") as r:
    pull = json.load(r)["token"]
req = urllib.request.Request(
    f"https://ghcr.io/v2/devugolok/{name}/manifests/{tag}",
    headers={
        "Authorization": "Bearer " + pull,
        "Accept": ", ".join([
            "application/vnd.oci.image.index.v1+json",
            "application/vnd.docker.distribution.manifest.list.v2+json",
            "application/vnd.docker.distribution.manifest.v2+json",
        ]),
    },
)
try:
    with urllib.request.urlopen(req) as r:
        print("anonymous", r.status, r.headers.get("Docker-Content-Digest", ""))
except urllib.error.HTTPError as e:
    print("anonymous", e.code)
    sys.exit(1)
PY
