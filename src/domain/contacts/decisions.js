// Решения по заявкам и контактам, общие для всех устройств владельца
// (CONTACTS-FSM.md §1.7). Раньше «отклонил», «удалил» и «заблокировал» жили
// только в локальной contactRelationships: после переустановки или на втором
// устройстве реле заново отдавало старые 3001 (gift wrap без since), и заявка,
// давно отклонённая, снова появлялась во «Входящих» с уведомлением.
//
// Документ — адресуемое событие kind 30078 (NIP-78, данные приложения) с одним
// тегом d. Содержимое — NIP-44 самому себе, ни одного публичного тега кроме d:
// реле и любой читатель видят только «у этого pubkey есть документ решений»,
// но не с кем и какие.
//
// Форма расшифрованного содержимого: { v: 1, peers: { <peer hex>: { s, at } } }.
//   s  — "rejected" | "removed" | "blocked" | "cleared";
//   at — секунды, метка решения (та же, что resolvedAt в автомате).
// "cleared" — снятие решения (разблокировка): без него слияние по max(at)
// вернуло бы старую блокировку с другого устройства.
// Слияние — по каждому peer отдельно, побеждает больший at, при равенстве —
// фиксированный порядок STATUS_RANK, чтобы два устройства сошлись к одному.
import { sign } from "../../core/crypto/sign.js";
import { getPublicKey } from "../../core/crypto/keys.js";
import { encrypt as nip44Encrypt, decrypt as nip44Decrypt, MAX_PLAINTEXT_BYTES } from "../../core/crypto/nip44.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export const CONTACT_DECISIONS_KIND = 30078;
export const CONTACT_DECISIONS_D = "ugolok/contact-decisions";

export const DECISION_STATUSES = Object.freeze(["rejected", "removed", "blocked", "cleared"]);
// Тайбрейк при равном at: блокировка сильнее удаления, удаление сильнее отказа,
// «снято» слабее всех (в ту же секунду решение важнее отмены, которую могли
// не увидеть).
const STATUS_RANK = { cleared: 0, rejected: 1, removed: 2, blocked: 3 };

const PEER_HEX = /^[0-9a-f]{64}$/;

function validEntry(entry) {
	return entry && typeof entry === "object" && DECISION_STATUSES.includes(entry.s) && Number.isInteger(entry.at) && entry.at > 0;
}

// a побеждает b?
function wins(a, b) {
	if (!b) return true;
	if (a.at !== b.at) return a.at > b.at;
	return STATUS_RANK[a.s] > STATUS_RANK[b.s];
}

export function isDecisionsEvent(event) {
	return event?.kind === CONTACT_DECISIONS_KIND && Array.isArray(event.tags) && event.tags.some((t) => t[0] === "d" && t[1] === CONTACT_DECISIONS_D);
}

// Map<peer,{s,at}> из любых источников; невалидные записи молча пропускаются.
export function mergeDecisions(...maps) {
	const out = new Map();
	for (const map of maps) {
		if (!map) continue;
		for (const [peer, entry] of map) {
			if (!PEER_HEX.test(peer) || !validEntry(entry)) continue;
			if (wins(entry, out.get(peer))) out.set(peer, { s: entry.s, at: entry.at });
		}
	}
	return out;
}

// true, если в candidate есть хоть одна запись, которой нет в base или она там
// проигрывает (то есть публикация candidate что-то добавит к base).
export function decisionsAddTo(candidate, base) {
	for (const [peer, entry] of candidate) {
		const other = base.get(peer);
		if (!other || (other.s !== entry.s || other.at !== entry.at) && wins(entry, other)) return true;
	}
	return false;
}

function serialize(map) {
	const peers = {};
	for (const [peer, entry] of [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) peers[peer] = { s: entry.s, at: entry.at };
	return JSON.stringify({ v: 1, peers });
}

// Предел NIP-44 — 65535 байт открытого текста (~600 записей). Если не влезает,
// выбрасываем сначала «снято», потом самые старые отказы/удаления; блокировки —
// последними (их же дублирует закрытый список kind 10000).
const DROP_ORDER = { cleared: 0, rejected: 1, removed: 1, blocked: 2 };
export function compactDecisions(map, maxBytes = MAX_PLAINTEXT_BYTES) {
	let current = new Map(map);
	const size = (m) => new TextEncoder().encode(serialize(m)).length;
	if (size(current) <= maxBytes) return current;
	const order = [...current.entries()].sort((a, b) => DROP_ORDER[a[1].s] - DROP_ORDER[b[1].s] || a[1].at - b[1].at);
	for (const [peer] of order) {
		current.delete(peer);
		if (size(current) <= maxBytes) break;
	}
	return current;
}

export function buildDecisionsEvent(privKey, decisions, createdAt = Math.floor(Date.now() / 1000)) {
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	const content = nip44Encrypt(serialize(compactDecisions(mergeDecisions(decisions))), privKey, ownPubHex);
	return sign({ kind: CONTACT_DECISIONS_KIND, tags: [["d", CONTACT_DECISIONS_D]], content, created_at: createdAt }, privKey);
}

// Бросает на чужом/битом/нерасшифровываемом событии — вызывающий решает,
// пропустить ли его (не применять «пустой» документ поверх настоящего).
export function parseDecisionsEvent(event, privKey) {
	if (!isDecisionsEvent(event)) throw new Error("не документ решений по контактам");
	const ownPubHex = bytesToHex(getPublicKey(privKey));
	if (event.pubkey && event.pubkey !== ownPubHex) throw new Error("документ решений чужого аккаунта");
	const parsed = JSON.parse(nip44Decrypt(event.content, privKey, ownPubHex));
	const peers = parsed && typeof parsed === "object" && parsed.peers && typeof parsed.peers === "object" ? parsed.peers : parsed;
	return mergeDecisions(new Map(Object.entries(peers ?? {})));
}

// Решения, которые уже есть в локальной contactRelationships (миграция при
// первом запуске новой версии и страховка для решений, принятых офлайн):
// REJECTED_BY_ME -> rejected, BLOCKED -> blocked, NONE с resolvedAt > 0 ->
// removed (контакт был удалён, заявка отменена или отклонена — в любом случае
// всё, что старше resolvedAt, уже решено).
export function decisionsFromRelationships(states) {
	const out = new Map();
	for (const state of states) {
		const at = state?.resolvedAt || 0;
		if (!at) continue;
		if (state.name === "REJECTED_BY_ME") out.set(state.peerPubkey, { s: "rejected", at });
		else if (state.name === "BLOCKED") out.set(state.peerPubkey, { s: "blocked", at });
		else if (state.name === "NONE") out.set(state.peerPubkey, { s: "removed", at });
	}
	return mergeDecisions(out);
}

// Локально выведенные решения дополняют документ, но не спорят с ним в ту же
// секунду: запись документа с at >= выведенного остаётся как есть (иначе
// «снято» после разблокировки, оставившей NONE с тем же resolvedAt,
// превращалось бы в «удалён»). Блокировка, уже записанная блокировкой, не
// переписывается: resolvedAt BLOCKED на втором устройстве — created_at списка
// kind 10000, и каждое новое устройство иначе переиздавало бы документ зря.
export function fillDecisions(base, derived) {
	const out = new Map(base);
	for (const [peer, entry] of derived) {
		const existing = out.get(peer);
		if (existing && existing.s === "blocked" && entry.s === "blocked") continue;
		if (!existing || existing.at < entry.at) out.set(peer, { s: entry.s, at: entry.at });
	}
	return out;
}
