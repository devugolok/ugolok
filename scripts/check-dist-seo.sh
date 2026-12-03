#!/usr/bin/env bash
# NAY-47: H1/boot-intro должны быть в начале HTML (агенты читают ~первые 100k).
set -euo pipefail

INDEX="${1:-dist/index.html}"
LIMIT="${H1_BYTE_LIMIT:-20000}"

if [ ! -f "$INDEX" ]; then
  echo "check-dist-seo: $INDEX не существует" >&2
  exit 1
fi

python3 - "$INDEX" "$LIMIT" <<'PY'
import sys
from pathlib import Path
path, limit = Path(sys.argv[1]), int(sys.argv[2])
data = path.read_bytes()
h1 = data.find(b"<h1>")
boot = data.find(b"boot-intro")
print(f"check-dist-seo: size={len(data)} h1_offset={h1} boot-intro_offset={boot} limit={limit}")
if h1 < 0:
    print("check-dist-seo: <h1> не найден", file=sys.stderr)
    sys.exit(1)
if h1 > limit:
    print(f"check-dist-seo: <h1> на байте {h1}, нужен ≤ {limit}", file=sys.stderr)
    sys.exit(1)
# llms.txt должен попасть в dist рядом с index (не SPA-фолбэк на проде).
llms = path.parent / "llms.txt"
if not llms.is_file():
    print("check-dist-seo: dist/llms.txt отсутствует", file=sys.stderr)
    sys.exit(1)
print("check-dist-seo: ok")
PY
