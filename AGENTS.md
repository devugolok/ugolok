# Заметки для агентов

- Перед коммитом работает Lefthook (`lefthook.yml`): stylelint по staged CSS и связанные тесты (`scripts/pre-commit-tests.mjs`). Один раз после `npm ci`: `npx lefthook install`.
- Пропустить хуки разово: `LEFTHOOK=0 git commit …` (не отключайте ради зелени — чините причину).
- CI (`scripts/ci-check.sh`) lefthook не вызывает; отсутствие хуков на runner’е сборку не ломает.
- Лимит размера сборки (Size Limit / gzip index) уже есть в `scripts/check-dist-size.sh`; отдельный Size Limit **не** добавляем (решение Андрея 2026-11-06).
