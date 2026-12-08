// GATEWAY-TZ-1.md §2. Решение write-policy как чистая функция — без stdin/
// stdout и файлов, чтобы тестироваться без запуска strfry
// (tests/whitelist-plugin.test.js). whitelist-plugin.mjs остаётся тонкой
// обёрткой: читает файлы на каждое событие и печатает ответ.
import { isClean } from "../../src/domain/discovery/wordfilter.js";
import { discoveryExpiryProblem } from "../../src/domain/discovery/discovery-expiry.js";
import { mergeLimits } from "./rate-limit.mjs";

const DISCOVERY_KIND = 30073;
// ТЗ-03: пачки журнала загрузок подписаны ПРОИЗВОДНЫМ ключом (не тем, что в whitelist).
// Оператор добавляет в whitelist основные ключи и не может знать производные, поэтому при
// включённом whitelist журнал молча перестал бы публиковаться. Эти kind'ы принимаются от
// любого автора (лимиты и размер события действуют как обычно). Отключить или расширить
// список — policy.json: "openKinds": [] / [30076, ...].
export const JOURNAL_KIND = 30076;
export const DEFAULT_OPEN_KINDS = Object.freeze([JOURNAL_KIND]);

export function openKindsOf(policy) {
	if (!Array.isArray(policy?.openKinds)) return DEFAULT_OPEN_KINDS;
	return policy.openKinds.filter((k) => Number.isInteger(k));
}

// Откуда пришло событие — поле sourceType из протокола плагина
// (strfry-src/docs/plugins.md): IP4/IP6 — клиентский сокет, Import/Stored —
// локальные операции оператора, Stream/Sync — обмен с другим реле. Для
// Stream/Sync strfry кладёт в sourceInfo URL удалённого реле
// (cmd_sync.cpp/cmd_stream.cpp/cmd_router.cpp — проверено по исходникам).
// Всё, чего нет в MIRROR_SOURCES (в том числе отсутствующее поле), идёт по
// прежнему правилу для своих — поведение текущей установки не меняется.
const MIRROR_SOURCES = new Set(["Sync", "Stream"]);

export function isMirrorSource(req) {
	return MIRROR_SOURCES.has(req?.sourceType);
}

// Личная переписка и служебные события не зеркалируются НИКОГДА, что бы ни
// написали в peers.json (GATEWAY-TZ-1.md §6: адресная доставка — другой
// режим). Это страховка от опечатки в конфиге, а не основной фильтр: основной —
// явный список kind'ов в peers.json.
// 4/13/14/1059 — DM и gift wrap; 443–446, 10050, 10051 — MLS-сообщения,
// welcome, key package, зеркало истории; 20075 — сигналинг звонков;
// 20078 — присутствие сессии (эфемерное, на зеркало не кладём); 24242/22242
// — авторизации Blossom/служебные; 29001 — объявления «Быстрой связи»;
// 30078 — закрытые данные приложения (решения по контактам: отказы, удаления,
// блокировки — зашифрованы себе, но и метаданные «когда менялось» наружу не нужны).
// 30080 — надгробия удалённых чатов, тоже зашифрованы себе.
export const NEVER_MIRROR_KINDS = new Set([4, 13, 14, 1059, 443, 444, 445, 446, 10050, 10051, 20075, 20078, 22242, 24242, 29001, 30078, 30080]);

// Федеративный вход — не зеркало (Sync/Stream) и не обычный клиент.
// Событие пришло по внутреннему websocket с X-Forwarded-For = FEDERATION_INGRESS_IP
// (NAY-169: снаружи через Caddy этот адрес не подделать). Лимит новых ключей
// на IP его не режет. NEVER_MIRROR_KINDS здесь не участвует: это другой путь.
export const FEDERATION_PUBLIC_KINDS = new Set([0, 443, 10002, 10050, 10051]);
export const FEDERATION_GROUP_KIND = 445;

export function isFederationIngress(req, ingressIP) {
	if (!ingressIP) return false;
	if (req?.sourceType !== "IP4" && req?.sourceType !== "IP6") return false;
	return String(req.sourceInfo ?? "") === String(ingressIP);
}

export function hTags(event) {
	const tags = Array.isArray(event?.tags) ? event.tags : [];
	const out = [];
	for (const tag of tags) {
		if (Array.isArray(tag) && tag[0] === "h" && tag[1]) out.push(String(tag[1]));
	}
	return out;
}

// ownGroups — Set или список h. Чужой 445 без h из набора не принимается.
// 1059 с этого входа — конверт, который federation-server уже проверил.
export function federationDecision(event, ownGroups) {
	if (FEDERATION_PUBLIC_KINDS.has(event?.kind)) return { action: "accept" };
	if (event?.kind === 1059) return { action: "accept" };
	if (event?.kind === FEDERATION_GROUP_KIND) {
		const hs = hTags(event);
		const allowed = ownGroups instanceof Set ? ownGroups : new Set(ownGroups ?? []);
		if (hs.length > 0 && hs.every((h) => allowed.has(h))) return { action: "accept" };
		return { action: "reject", msg: "blocked: federation group is not local" };
	}
	return { action: "reject", msg: "blocked: kind not allowed from federation" };
}

// Пустой путь — плагин молчит. Федеративный вход в spool не пишем: это чужой конверт.
export function shouldSpoolGift(event, spoolPath, ingress) {
	return Boolean(spoolPath) && !ingress && event?.kind === 1059;
}

// Догон 445 в push не идёт. Свежий 1059 с федеративного входа — одно уведомление.
export function shouldPush(kind, ingress) {
	if (!ingress) return true;
	return kind === 1059;
}

// Строка журнала местных групп: только h и время, без ключей.
export function localGroupLines(event, nowSec) {
	return hTags(event).map((h) => JSON.stringify({ h, t: nowSec }));
}

function normalizeUrl(url) {
	return String(url ?? "")
		.trim()
		.toLowerCase()
		.replace(/\/+$/, "");
}

// peers.json: { "kinds": [числа], "peers": [{ "id", "name", "url", "kinds"? }] }.
// Пустой файл, отсутствие файла, битый JSON, пустой список пиров или пустой
// список kind'ов — всё это «зеркалу нельзя ничего» (loadPeers в плагине
// превращает ошибки чтения в null).
function peerFor(req, peers) {
	if (!peers || !Array.isArray(peers.peers)) return null;
	const source = normalizeUrl(req.sourceInfo);
	if (!source) return null;
	return peers.peers.find((p) => p && p.url && normalizeUrl(p.url) === source) ?? null;
}

function mirrorKindAllowed(kind, peer, peers) {
	if (NEVER_MIRROR_KINDS.has(kind)) return false;
	const kinds = Array.isArray(peer.kinds) ? peer.kinds : peers.kinds;
	return Array.isArray(kinds) && kinds.includes(kind);
}

function collectStrings(value, out) {
	if (typeof value === "string") out.push(value);
	else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
	else if (value && typeof value === "object") for (const item of Object.values(value)) collectStrings(item, out);
}

function discoveryContentIsClean(event, stopwords) {
	let content;
	try {
		content = JSON.parse(event.content);
	} catch {
		return isClean(String(event?.content ?? ""), stopwords);
	}
	const texts = [];
	collectStrings(content, texts);
	return texts.every((text) => isClean(text, stopwords));
}

// Пачка журнала — одно d-имя uploads-YYYY-MM-DD-<8 hex>-<seq> и base64
// шифротекста. Производный ключ по-прежнему не в whitelist (релей не связывает
// пачку с аккаунтом), но открытый kind больше не принимает произвольный текст.
const JOURNAL_D = /^uploads-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}-\d+$/;
const JOURNAL_B64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function journalShapeOK(event) {
	const content = String(event?.content ?? "");
	if (content.length < 40 || content.length > 65536) return false;
	if (!JOURNAL_B64.test(content)) return false;
	const tags = Array.isArray(event?.tags) ? event.tags : [];
	if (tags.length !== 1 || tags[0]?.[0] !== "d") return false;
	return JOURNAL_D.test(String(tags[0][1] ?? ""));
}

// Документ решений по контактам (kind 30078, d=ugolok/contact-decisions) —
// только d-тег и NIP-44 шифротекст (base64). Никаких p-тегов: иначе реле
// показывало бы, кого человек отклонил или заблокировал. Чужие d-имена kind
// 30078 (NIP-78, другие приложения того же ключа) не трогаем.
export const CONTACT_DECISIONS_KIND = 30078;
export const CONTACT_DECISIONS_D = "ugolok/contact-decisions";
export const CHAT_TOMBSTONE_KIND = 30080;
const TOMBSTONE_D = /^[0-9a-f]{64}$/;
const NIP44_B64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function isContactDecisionsEvent(event) {
	if (event?.kind !== CONTACT_DECISIONS_KIND || !Array.isArray(event.tags)) return false;
	return event.tags.some((t) => Array.isArray(t) && t[0] === "d" && t[1] === CONTACT_DECISIONS_D);
}

export function contactDecisionsShapeOK(event) {
	const content = String(event?.content ?? "");
	// NIP-44 v2: минимум 132 символа base64, максимум — 65535 байт текста.
	if (content.length < 132 || content.length > 90000) return false;
	if (!NIP44_B64.test(content)) return false;
	const tags = Array.isArray(event?.tags) ? event.tags : [];
	return tags.length === 1 && tags[0]?.[0] === "d" && tags[0]?.[1] === CONTACT_DECISIONS_D && tags[0].length === 2;
}

// Надгробия чатов (kind 30080): один непрозрачный d-тег (64 hex) и NIP-44
// шифротекст. Открытый список контактов в тегах или в content не принимается.
export function chatTombstoneShapeOK(event) {
	if (event?.kind !== CHAT_TOMBSTONE_KIND) return false;
	const content = String(event?.content ?? "");
	if (content.length < 132 || content.length > 90000) return false;
	if (!NIP44_B64.test(content)) return false;
	const tags = Array.isArray(event?.tags) ? event.tags : [];
	return tags.length === 1 && tags[0]?.[0] === "d" && TOMBSTONE_D.test(String(tags[0]?.[1] ?? "")) && tags[0].length === 2;
}

// ctx: { whitelist: Set<string>, peers: object|null, stopwords: string[]|() => string[] }.
// stopwords — функция, чтобы читать файл только для kind 30073, как раньше.
//   policy — { mode: "open"|"readonly", limits }, перечитывается плагином на каждое
//            событие (рубильник без перезапуска, как whitelist.json);
//   limiter — createLimiter() из rate-limit.mjs (без него лимитов нет, как раньше);
//   now — часы для тестов.
export function decide(req, { whitelist, peers, stopwords, policy, limiter, now, federation }) {
	const res = { id: req.event.id };
	const event = req.event;

	if (isMirrorSource(req)) {
		// Зеркальный поток судится ТОЛЬКО по peers.json. Whitelist по pubkey и
		// его "*" здесь намеренно не участвуют: события чужих пользователей в
		// нём по определению нет, а "*" (dev-режим «пускать всех») не должен
		// превращаться в «принимать всё, что тянется с любого пира».
		const peer = peerFor(req, peers);
		if (!peer) {
			res.action = "reject";
			res.msg = "blocked: mirror source is not a configured peer";
			return res;
		}
		if (!mirrorKindAllowed(event.kind, peer, peers)) {
			res.action = "reject";
			res.msg = "blocked: kind not allowed from mirror";
			return res;
		}
		res.action = "accept";
	} else {
		const pubkey = (event?.pubkey ?? "").toLowerCase();
		if (policy?.mode === "readonly") {
			// AUDIT-EGOROD G4: аварийный рубильник — запись клиентов закрыта одной
			// правкой policy.json, без пересборки и перезапуска strfry.
			res.action = "reject";
			res.msg = "blocked: relay is temporarily read-only";
			return res;
		}
		if (isFederationIngress(req, federation?.ingressIP)) {
			// Чужие ключи с федеративного входа не проходят whitelist и не
			// съедают лимит «60 новых ключей в час» — иначе 445/1059 режутся.
			const decision = federationDecision(event, federation?.ownGroups);
			res.action = decision.action;
			if (decision.msg) res.msg = decision.msg;
		} else if (whitelist.has("*") || whitelist.has(pubkey) || openKindsOf(policy).includes(event.kind)) {
			res.action = "accept";
		} else {
			res.action = "reject";
			res.msg = "blocked: pubkey not on whitelist";
		}
		// AUDIT-EGOROD G1: лимиты только для тех, кого whitelist уже пустил, и
		// только для клиентских сокетов (Import/Stored — операции оператора).
		// Федеративный вход сюда не попадает: решение уже принято выше.
		if (res.action === "accept" && !isFederationIngress(req, federation?.ingressIP) && limiter && (req.sourceType === "IP4" || req.sourceType === "IP6")) {
			const limited = limiter.check({ ip: req.sourceInfo, pubkey, kind: event.kind, now: now ?? Date.now(), limits: mergeLimits(policy?.limits) });
			if (limited) {
				res.action = "reject";
				res.msg = `rate-limited: ${limited.reason}`;
			}
		}
	}

	if (res.action === "accept" && event.kind === JOURNAL_KIND && !journalShapeOK(event)) {
		res.action = "reject";
		res.msg = "blocked: journal event has the wrong shape";
		return res;
	}

	if (res.action === "accept" && isContactDecisionsEvent(event) && !contactDecisionsShapeOK(event)) {
		res.action = "reject";
		res.msg = "blocked: contact decisions event has the wrong shape";
		return res;
	}

	if (res.action === "accept" && event.kind === CHAT_TOMBSTONE_KIND && !chatTombstoneShapeOK(event)) {
		res.action = "reject";
		res.msg = "blocked: chat tombstone event has the wrong shape";
		return res;
	}

	if (res.action === "accept" && event.kind === DISCOVERY_KIND) {
		// Видимая карточка — только с expiration = visibleUntil и не дальше суток
		// (discovery-expiry.js). Скрывающее событие (visible:false) не ограничено.
		const problem = discoveryExpiryProblem(event);
		if (problem) {
			res.action = "reject";
			res.msg = `blocked: discovery visibility ${problem}`;
			return res;
		}
		const words = typeof stopwords === "function" ? stopwords() : (stopwords ?? []);
		if (!discoveryContentIsClean(event, words)) {
			res.action = "reject";
			res.msg = "blocked: discovery content failed wordlist filter";
		}
	}
	return res;
}

// Какие kind'ы реально тянуть/держать у данного пира: те же правила, что в
// decide() — единый источник, чтобы фильтр тяги (mirror-pull.mjs), очистка
// (mirror-prune.mjs) и политика приёма не разошлись.
export function effectiveMirrorKinds(peer, peers) {
	const kinds = Array.isArray(peer?.kinds) ? peer.kinds : peers?.kinds;
	if (!Array.isArray(kinds)) return [];
	return kinds.filter((k) => Number.isInteger(k) && !NEVER_MIRROR_KINDS.has(k));
}
