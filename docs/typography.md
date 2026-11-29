# Типографика статьи

Текст поста на его странице (`MarkdownView variant="article"`) и в редакторе
(класс `article` на `.ProseMirror`) набирается одними правилами —
`src/styles/components/article.css`. Все величины — токены `--article-*` в
`src/styles/minimal.css` (слой `tokens`). Комментарии, чат и справка остаются
на компактной `.md-view` и этих правил не видят.

## Значения

| Токен | Значение | Почему |
|---|---|---|
| `--article-size` | `--step-0 × 1.0625` ≈ 17px | тело на экране — 15–25px (Butterick, «Point size») |
| `--article-leading` | 1.55 | 120–145% кегля для печати; на экране и при длинной строке — чуть больше (Butterick, «Line spacing») |
| `--article-flow` | кегль × интерлиньяж = 1 строка | базовая единица ритма; все вертикальные отступы — её доли (Bringhurst, «Vertical Motion») |
| между блоками | `1 × flow` | абзацы, списки, цитаты, картинки |
| `--article-flow-item` | `flow / 4` | пункты списка заметно ближе, чем абзацы |
| `--article-heading-above` | `flow × 1.5` | заголовок отделён от предыдущего текста… |
| `--article-heading-below` | `flow / 3` | …и прижат к своему (Butterick, «Headings» и «Space above and below») |
| `--article-heading-leading` | 1.2 | крупному кеглю нужно меньше интерлиньяжа |
| `--article-h1/h2/h3` | `--step-3/2/1` | модульная шкала 1.2 (узкий экран) / 1.25 (широкий) (utopia.fyi) |
| `--article-measure` | 66ch | 45–90 знаков, идеал ~66 (Bringhurst, «Choose a comfortable measure»; Butterick, «Line length») |

Вертикальные отступы считаются от rem-кегля статьи, не от `em` элемента:
шаг ритма одинаков и у абзаца, и у заголовка.

## Поток

Отступ задаёт только сосед сверху: `.article > * + * { margin-block-start }`,
у самого блока `margin-block: 0`, у первого — ноль. Это «Stack» из Every
Layout (он же «lobotomized owl» Хейдона Пикеринга): нет схлопывания полей,
нет лишнего воздуха у краёв, контейнер сам решает зазор вокруг статьи.

## Источники

- Matthew Butterick, *Practical Typography* — https://practicaltypography.com
  (Point size, Line spacing, Line length, Headings, Space above and below).
- Robert Bringhurst, *The Elements of Typographic Style* — §2.1.2 (measure),
  §2.2 (vertical motion).
- Heydon Pickering, Andy Bell, *Every Layout* — «The Stack»,
  https://every-layout.dev/layouts/stack/.
- Utopia — fluid type & space scales, https://utopia.fyi.
