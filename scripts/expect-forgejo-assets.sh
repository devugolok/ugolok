#!/usr/bin/env bash
# Проверяет, что релиз Forgejo содержит все ожидаемые пакеты.
# Использование: expect-forgejo-assets.sh TAG NEEDLE [NEEDLE...]
# NEEDLE — подстрока имени ассета. Нужен FORGEJO_RELEASE_TOKEN.
set -euo pipefail

if [ "$#" -lt 2 ]; then
	echo "использование: $0 TAG NEEDLE..." >&2
	exit 1
fi
if [ -z "${FORGEJO_RELEASE_TOKEN:-}" ]; then
	echo "нет FORGEJO_RELEASE_TOKEN" >&2
	exit 1
fi

TAG="$1"
shift
api="https://git.ugolok.tech/api/v1/repos/naysy/ugolok"
body=$(curl -sf -H "Authorization: token ${FORGEJO_RELEASE_TOKEN}" "${api}/releases/tags/${TAG}")
missing=$(printf '%s' "$body" | NEEDLES="$(printf '%s\n' "$@")" node -e "
	let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
		let body={};
		try{body=JSON.parse(d)}catch{}
		const names=(Array.isArray(body.assets)?body.assets:[]).map(a=>a&&a.name||'');
		const needles=process.env.NEEDLES.split('\n').filter(Boolean);
		const missing=needles.filter(n=>!names.some(name=>name.includes(n)));
		process.stdout.write(missing.join('\n'));
	});
")
if [ -n "$missing" ]; then
	echo "в релизе ${TAG} нет ассетов:" >&2
	printf '%s\n' "$missing" >&2
	exit 1
fi
echo "релиз ${TAG} содержит все ожидаемые пакеты"
