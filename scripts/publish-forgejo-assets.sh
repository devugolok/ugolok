#!/usr/bin/env bash
# Публикует готовые файлы релиза сразу в Forgejo.
# GitHub Actions artifacts не используем: у приватного репозитория кончилась
# квота, а пересчёт занимает 6–12 часов (так упал тег v0.0.20).
#
# Использование:
#   publish-forgejo-assets.sh TAG PREFIX ROOT FILE [FILE...]
# Имя ассета: ${TAG}-${PREFIX}-${путь относительно ROOT, «/» → «_»}.
# Так же job publish раньше называл файлы внутри скачанного артефакта.
#
# DRY_RUN=1 печатает имена и не ходит в сеть (токен не нужен).
set -euo pipefail

if [ "$#" -lt 4 ]; then
	echo "использование: $0 TAG PREFIX ROOT FILE..." >&2
	exit 1
fi

TAG="$1"
PREFIX="$2"
ROOT="$3"
shift 3

case "$TAG" in
	v[0-9]*.[0-9]*.[0-9]*) ;;
	*)
		echo "ожидается тег vX.Y.Z, получено: $TAG" >&2
		exit 1
		;;
esac

names=()
for file in "$@"; do
	if [ ! -f "$file" ]; then
		echo "нет файла: $file" >&2
		exit 1
	fi
	case "$file" in
		"$ROOT"/*) rel="${file#"$ROOT"/}" ;;
		*)
			echo "файл вне корня $ROOT: $file" >&2
			exit 1
			;;
	esac
	names+=("${TAG}-${PREFIX}-${rel//\//_}")
done

if [ "${DRY_RUN:-}" = "1" ]; then
	printf '%s\n' "${names[@]}"
	exit 0
fi

if [ -z "${FORGEJO_RELEASE_TOKEN:-}" ]; then
	echo "нет FORGEJO_RELEASE_TOKEN" >&2
	exit 1
fi

api="https://git.ugolok.tech/api/v1/repos/naysy/ugolok"
export TAG

json_id() {
	node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{const j=JSON.parse(d);process.stdout.write(String(j.id||''))}catch{process.stdout.write('')}})"
}

release_id=""
for attempt in 1 2 3 4 5 6 7 8; do
	release_id=$(curl -sf -H "Authorization: token ${FORGEJO_RELEASE_TOKEN}" "${api}/releases/tags/${TAG}" | json_id || true)
	if [ -n "$release_id" ]; then
		break
	fi
	# Heredoc, не node -e в кавычках: bash 3.2 на macos-latest раскрывает
	# {tag_name, name, ...} внутри "$(...)" и ломает JSON.
	release_body=$(node <<'EOF'
console.log(JSON.stringify({
	tag_name: process.env.TAG,
	name: process.env.TAG,
	body: "Автоматический релиз CI.",
	draft: false,
	prerelease: false,
}))
EOF
)
	release_id=$(curl -sf -X POST "${api}/releases" \
		-H "Authorization: token ${FORGEJO_RELEASE_TOKEN}" \
		-H "Content-Type: application/json" \
		-d "$release_body" \
		| json_id || true)
	if [ -n "$release_id" ]; then
		break
	fi
	sleep "$attempt"
done

if [ -z "$release_id" ]; then
	echo "не удалось открыть релиз ${TAG}" >&2
	exit 1
fi

release_json=$(curl -sf -H "Authorization: token ${FORGEJO_RELEASE_TOKEN}" "${api}/releases/${release_id}")

i=0
for file in "$@"; do
	name="${names[$i]}"
	i=$((i + 1))
	existing=$(printf '%s' "$release_json" | TAG_NAME="$name" node -e "
		let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
			const name=process.env.TAG_NAME;
			let body={};
			try{body=JSON.parse(d)}catch{}
			const list=Array.isArray(body.assets)?body.assets:[];
			const hit=list.find(a=>a&&a.name===name);
			process.stdout.write(hit?String(hit.id):'');
		});
	")
	if [ -n "$existing" ]; then
		curl -fsS -X DELETE -H "Authorization: token ${FORGEJO_RELEASE_TOKEN}" \
			"${api}/releases/${release_id}/assets/${existing}" >/dev/null
	fi
	# curl на Windows открывает путь в системной ANSI-кодировке и падает
	# с кодом 26 на «Уголок_….exe». В релиз уходит то же имя, байты читаются
	# из временного файла с латинским путём.
	payload="$file"
	tmp_payload=""
	if printf '%s' "$file" | LC_ALL=C grep -q '[^ -~]'; then
		tmp_payload=$(mktemp)
		cp -- "$file" "$tmp_payload"
		payload="$tmp_payload"
	fi
	enc=$(node -e "process.stdout.write(encodeURIComponent(process.argv[1]))" "$name")
	if ! curl -fsS -X POST "${api}/releases/${release_id}/assets?name=${enc}" \
		-H "Authorization: token ${FORGEJO_RELEASE_TOKEN}" \
		-F "attachment=@${payload}"; then
		rm -f "$tmp_payload"
		echo "не удалось загрузить ${name}" >&2
		exit 1
	fi
	rm -f "$tmp_payload"
	echo "загружено: ${name}"
done

echo "Релиз: https://git.ugolok.tech/naysy/ugolok/releases/tag/${TAG}"
