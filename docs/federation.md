# Федеративный вход в свой relay

Спайк NAY-169. Решение: **маркер `X-Forwarded-For`**, не `strfry import`.

Входящие 1059/445 от пира надо класть в свой relay так, чтобы write-policy
отличила их от обычного клиента. Лимит 60 новых ключей в час на IP
(`server/strfry/rate-limit.mjs`, `newPubkeysPerIpPerHour`) режет пачку,
пришедшую с одного соединения. Образ `ugolok-strfry:local` общий у test и
боя, strfry не патчим.

## Решение

Federation-server открывает websocket **напрямую** на свой strfry, минуя
Caddy, и ставит ровно один заголовок:

```
X-Forwarded-For: 198.18.0.1
```

Плагин получает `sourceType: "IP4"` и `sourceInfo: "198.18.0.1"`.
Повторная публикация того же id плагин не вызывает.

Снаружи, через Caddy, этот адрес подделать нельзя: в
`deploy/caddy/test.caddy` стоит `header_up X-Forwarded-For {remote_host}`,
заголовок клиента заменяется.

`strfry import` write-policy не вызывает. Маркера нет, и push-forward из
плагина не сработает. Запасной путь (import + своя отправка push) не берём.

Маркер — один адрес. Список через запятую strfry не разбирает и откатывается
на TCP-соседа.

## Ревизия

Образ не пересобирался. Бинарник test и одноразового контейнера:

```
strfry 1.1.2-146-gc65da49
```

Это `c65da4906ca61ee8f810a069bc66039144cececb`, тот же HEAD, что
`/opt/ugolok/island/relay-src`.

`4cd3cf64850caf47dda46c2a2abbbf3525a64d10` на два коммита новее: bump golpe и
явные шаблоны negentropy (`cmd_sync.cpp`, `RelayNegentropy.cpp`).
`RelayWebsocket` (`realIpHeader`) и путь write-policy между этими коммитами
не менялись. Отдельный бинарник 4cd3cf6 не собирался.

На test в `/opt/ugolok/island-test/strfry.conf`:

```
realIpHeader = "x-forwarded-for"
```

## Как мерили

Одноразовый контейнер из того же образа, пустая база, порт только
`127.0.0.1:17779`, `realIpHeader = "x-forwarded-for"`, плагин дописывает
`sourceType` / `sourceInfo` в jsonl и принимает событие. Контейнер после
замера удалён. Боевой relay, общий Caddy, образ и база test на запись
событий не трогались. На test — рукопожатие websocket и чтение журнала.

## Прямой сокет, один адрес

Два `EVENT` с одним id, заголовок `X-Forwarded-For: 198.18.0.1`.

Плагин, одна строка:

```
{"type":"new","sourceType":"IP4","sourceInfo":"198.18.0.1","kind":1,"id":"4157b8901daf3520d924b5557204e562a1fa7c2e5aa15a8bbef2d2f6dea1fb7d"}
```

Ответы relay:

```
["OK","4157b890…",true,""]
["OK","4157b890…",true,"duplicate: have this event"]
```

Журнал strfry (два соединения, плагин один раз):

```
[2] Connect from 198.18.0.1
[3] Connect from 198.18.0.1
```

## Без заголовка

`sourceInfo` — адрес docker-proxy, не маркер. Плагин тоже один раз на два
`EVENT`.

```
{"type":"new","sourceType":"IP4","sourceInfo":"172.17.0.1","kind":1,"id":"3824371cf6ccecd0613d33712b401ddf3e5af78e04203f06bfbfaa9fa28b5528"}
```

```
WARN| Couldn't parse IP from header x-forwarded-for:
[4] Connect from 172.17.0.1
[5] Connect from 172.17.0.1
```

Пустой заголовок strfry не принимает и пишет предупреждение, затем берёт
TCP-соседа.

## Список через запятую

`X-Forwarded-For: 198.18.0.1, 10.1.2.3` до плагина как маркер не доходит.

```
WARN| Couldn't parse IP from header x-forwarded-for: 198.18.0.1, 10.1.2.3
{"type":"new","sourceType":"IP4","sourceInfo":"172.17.0.1","kind":1,"id":"ed937cbf5a9d3962e5c474cd64dbe36e87c24e07e006f979a978d10041566c4b"}
```

Федеративный вход должен слать один адрес, без цепочки.

## import

Тот же контейнер, `strfry import` нового события и повтор:

```
Done. Processed 1 lines. 1 added, 0 rejected, 0 dups
Done. Processed 1 lines. 0 added, 0 rejected, 1 dups
```

Журнал плагина не вырос: ни `sourceType: "Import"`, ни повторного вызова.
Import событие в базу кладёт, write-policy не вызывает.

## Test, только журнал

Прямо на `127.0.0.1:7778` (минуя Caddy), с заголовком:

```
[296] Connect from 198.18.0.1
```

Прямо на тот же порт, без заголовка:

```
WARN| Couldn't parse IP from header x-forwarded-for:
[297] Connect from 172.20.0.1
```

Снаружи, `wss://relay.test.ugolok.tech`, рукопожатие с поддельным
`X-Forwarded-For: 198.18.0.1`. Ответ `HTTP/1.1 101`. В журнале strfry адрес
маркера нет, строка — внешний адрес клиента:

```
[298] Connect from <внешний адрес, не 198.18.0.1>
```

Событие в базу test не писалось. Конфиг, Caddy и образ не менялись.
`Connect from` — тот же `ipAddr`, который strfry отдаёт плагину как
`sourceInfo` (проверено журналом плагина на том же бинарнике).

## Память

`memory.current` cgroup, после событий:

| контейнер | байты | docker stats |
| --- | ---: | --- |
| одноразовый спайк | 16035840 | 14.75MiB / 256MiB |
| `ugolok-test-relay` | 22695936 | 21.12MiB / 256MiB |

VmRSS:

| процесс | VmRSS |
| --- | ---: |
| спайк, `strfry relay` | 11276 kB |
| спайк, `node` плагин | 42100 kB |
| test, `strfry relay` | 17632 kB |
| test, `whitelist-plugin.mjs` | 47120 kB |

Лимит relay на test — 256 МиБ. Живой relay с плагином занимает около 22 МиБ
по cgroup. Отдельный процесс node по VmRSS больше (общие файловые страницы
в cgroup целиком не входят). На 4 ГБ это не упор.

## Для задачи 2/5

- Вход — внутренний websocket и один `X-Forwarded-For: 198.18.0.1`.
- В `decide()` ветка «федеративный вход» смотрит на `sourceType` IP4/IP6 и
  `sourceInfo === 198.18.0.1`.
- Повтор того же id плагин не будит, второго push не будет.
- Import для входа не использовать.
