import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { decide, isMirrorSource, NEVER_MIRROR_KINDS, localGroupLines, FEDERATION_PUBLIC_KINDS, shouldSpoolGift, shouldPush } from "../server/strfry/write-policy.mjs";

// GATEWAY-TZ-1.md §2: политика записи различает своего и зеркало.
// Решение — чистая функция, strfry не нужен.

const OWN = "a".repeat(64);
const FOREIGN = "b".repeat(64);
const PEER_URL = "wss://peer.example";
const PEERS = { kinds: [30073, 30050], peers: [{ id: "b", name: "Инстанс Б", url: PEER_URL }] };

const ev = (pubkey, kind) => ({ id: "e".repeat(64), pubkey, kind, content: "" });
const client = (event) => ({ type: "new", event, sourceType: "IP4", sourceInfo: "203.0.113.5" });
const mirror = (event, extra = {}) => ({ type: "new", event, sourceType: "Sync", sourceInfo: PEER_URL, ...extra });
const ctx = (over = {}) => ({ whitelist: new Set([OWN]), peers: PEERS, stopwords: [], ...over });

test("1. своё событие, pubkey в whitelist → accept (поведение прежнее)", () => {
	assert.equal(decide(client(ev(OWN, 1)), ctx()).action, "accept");
	// и без peers.json вовсе, и с любым набором kind'ов — правило для своих не меняется
	assert.equal(decide(client(ev(OWN, 1)), ctx({ peers: null })).action, "accept");
});

test("2. чужое событие из клиентского сокета → reject, даже если kind разрешён для зеркала", () => {
	for (const sourceType of ["IP4", "IP6"]) {
		const res = decide({ ...client(ev(FOREIGN, 30073)), sourceType }, ctx());
		assert.equal(res.action, "reject");
		assert.match(res.msg, /whitelist/);
	}
});

test("3. чужое событие из зеркального потока, kind в списке → accept", () => {
	assert.equal(decide(mirror(ev(FOREIGN, 30050)), ctx()).action, "accept");
	assert.equal(decide(mirror(ev(FOREIGN, 30050), { sourceType: "Stream" }), ctx()).action, "accept");
	// URL пира сравнивается без учёта регистра и хвостового слэша
	assert.equal(decide(mirror(ev(FOREIGN, 30050), { sourceInfo: "WSS://Peer.Example/" }), ctx()).action, "accept");
});

test("4. чужое событие из зеркального потока, kind не в списке → reject", () => {
	const res = decide(mirror(ev(FOREIGN, 1)), ctx());
	assert.equal(res.action, "reject");
	assert.match(res.msg, /kind/);
});

test("5. peers.json отсутствует или пуст → всё зеркальное отвергается", () => {
	for (const peers of [null, {}, { kinds: [], peers: [] }, { kinds: [30050], peers: [] }, { kinds: [], peers: PEERS.peers }]) {
		assert.equal(decide(mirror(ev(FOREIGN, 30050)), ctx({ peers })).action, "reject", JSON.stringify(peers));
	}
});

test("зеркало от пира, которого нет в списке, отвергается; отключение пира правкой файла", () => {
	assert.equal(decide(mirror(ev(FOREIGN, 30050), { sourceInfo: "wss://other.example" }), ctx()).action, "reject");
	assert.equal(decide(mirror(ev(FOREIGN, 30050)), ctx({ peers: { kinds: [30050], peers: [] } })).action, "reject");
});

test("whitelist '*' (dev) не открывает зеркальный поток", () => {
	const wide = ctx({ whitelist: new Set(["*"]), peers: null });
	assert.equal(decide(client(ev(FOREIGN, 1)), wide).action, "accept", "клиентский сокет — как раньше");
	assert.equal(decide(mirror(ev(FOREIGN, 1)), wide).action, "reject");
});

test("личная переписка не зеркалируется, даже если её вписали в peers.json", () => {
	const reckless = { kinds: [...NEVER_MIRROR_KINDS], peers: [{ ...PEERS.peers[0], kinds: [...NEVER_MIRROR_KINDS] }] };
	for (const kind of NEVER_MIRROR_KINDS) {
		assert.equal(decide(mirror(ev(FOREIGN, kind)), ctx({ peers: reckless })).action, "reject", `kind ${kind}`);
	}
});

test("kinds пира перекрывают общий список", () => {
	const peers = { kinds: [30050], peers: [{ ...PEERS.peers[0], kinds: [30073] }] };
	assert.equal(decide(mirror(ev(FOREIGN, 30050)), ctx({ peers })).action, "reject");
	assert.equal(decide(mirror(ev(FOREIGN, 30073)), ctx({ peers })).action, "accept");
});

test("словарный фильтр discovery действует и на зеркальный поток", () => {
	const bad = { ...ev(FOREIGN, 30073), content: JSON.stringify({ bio: "плохоеслово" }) };
	const res = decide(mirror(bad), ctx({ stopwords: ["плохоеслово"] }));
	assert.equal(res.action, "reject");
	assert.match(res.msg, /wordlist/);
});

test("источники без sourceType (старый протокол) и Import/Stored идут по правилу для своих", () => {
	for (const sourceType of [undefined, "Import", "Stored"]) {
		assert.equal(isMirrorSource({ sourceType }), false);
	}
	assert.equal(decide({ type: "new", event: ev(FOREIGN, 1) }, ctx()).action, "reject");
	assert.equal(decide({ type: "new", event: ev(OWN, 1) }, ctx()).action, "accept");
});

const INGRESS = "198.18.0.1";
const ingress = (event) => ({ type: "new", event, sourceType: "IP4", sourceInfo: INGRESS });
const fed = (own) => ctx({ federation: { ingressIP: INGRESS, ownGroups: new Set(own ?? []) } });

test("без FEDERATION_INGRESS_IP чужой ключ с любого IP отвергается как раньше", () => {
	const req = { ...client(ev(FOREIGN, 0)), sourceInfo: INGRESS };
	assert.equal(decide(req, ctx()).action, "reject");
});

test("федеративный вход принимает публичные kind и не зовёт лимитер", () => {
	let limited = false;
	const limiter = { check() { limited = true; return { reason: "too many new keys from this address" }; } };
	for (const kind of FEDERATION_PUBLIC_KINDS) {
		const res = decide(ingress(ev(FOREIGN, kind)), { ...fed([]), limiter });
		assert.equal(res.action, "accept", `kind ${kind}`);
	}
	assert.equal(limited, false);
	assert.equal(decide(ingress(ev(FOREIGN, 1)), { ...fed([]), limiter }).action, "reject");
	assert.equal(limited, false);
});

test("федеративный 445 только со своим h; зеркало 445 по-прежнему закрыто", () => {
	const group = { ...ev(FOREIGN, 445), tags: [["h", "g1"]] };
	assert.equal(decide(ingress(group), fed(["g1"])).action, "accept");
	assert.equal(decide(ingress(group), fed([])).action, "reject");
	assert.equal(decide(ingress({ ...ev(FOREIGN, 445), tags: [["h", "g2"]] }), fed(["g1"])).action, "reject");
	assert.equal(decide(mirror(group), fed(["g1"])).action, "reject");
});

test("readonly закрывает и федеративный вход", () => {
	const res = decide(ingress(ev(FOREIGN, 0)), { ...fed([]), policy: { mode: "readonly" } });
	assert.equal(res.action, "reject");
	assert.match(res.msg, /read-only/);
});

test("федеративный вход принимает 1059 и не зовёт лимитер", () => {
	let limited = false;
	const limiter = { check() { limited = true; return { reason: "too many new keys from this address" }; } };
	const res = decide(ingress(ev(FOREIGN, 1059)), { ...fed([]), limiter });
	assert.equal(res.action, "accept");
	assert.equal(limited, false);
	assert.equal(shouldPush(1059, true), true);
	assert.equal(shouldPush(445, true), false);
	assert.equal(shouldPush(1, false), true);
});

test("spool 1059 только с путём и не для федеративного входа", () => {
	const event = ev(OWN, 1059);
	assert.equal(shouldSpoolGift(event, "", false), false);
	assert.equal(shouldSpoolGift(event, "/tmp/gift.jsonl", true), false);
	assert.equal(shouldSpoolGift(ev(OWN, 1), "/tmp/gift.jsonl", false), false);
	assert.equal(shouldSpoolGift(event, "/tmp/gift.jsonl", false), true);
});

test("журнал местных групп — только h и время", () => {
	const lines = localGroupLines({ tags: [["h", "g1"], ["p", "f".repeat(64)]] }, 10);
	assert.deepEqual(lines, ['{"h":"g1","t":10}']);
});

// Сам плагин, реальным протоколом: в репозитории peers.json пуст, значит
// Sync-поток отвергается, а клиентский — как раньше (whitelist.json = ["*"]).
test("плагин целиком: пустой peers.json → Sync отвергнут, клиентский сокет принят", async () => {
	const HERE = dirname(fileURLToPath(import.meta.url));
	const proc = spawn("node", [join(HERE, "../server/strfry/whitelist-plugin.mjs")], { stdio: ["pipe", "pipe", "inherit"] });
	const rl = createInterface({ input: proc.stdout, terminal: false });
	const lines = [];
	const waiters = [];
	rl.on("line", (l) => (waiters.shift() ?? ((v) => lines.push(v)))(JSON.parse(l)));
	const ask = (req) =>
		new Promise((resolve) => {
			waiters.push(resolve);
			proc.stdin.write(JSON.stringify(req) + "\n");
		});
	try {
		const viaSync = await ask(mirror(ev(FOREIGN, 30050)));
		assert.equal(viaSync.action, "reject");
		const viaClient = await ask(client(ev(FOREIGN, 1)));
		assert.equal(viaClient.action, "accept");
	} finally {
		proc.kill();
	}
});

function askPlugin(env, req) {
	const HERE = dirname(fileURLToPath(import.meta.url));
	const proc = spawn("node", [join(HERE, "../server/strfry/whitelist-plugin.mjs")], {
		stdio: ["pipe", "pipe", "inherit"],
		env: { ...process.env, ...env },
	});
	const rl = createInterface({ input: proc.stdout, terminal: false });
	return new Promise((resolve, reject) => {
		rl.on("line", (l) => {
			proc.kill();
			try {
				resolve(JSON.parse(l));
			} catch (e) {
				reject(e);
			}
		});
		proc.on("error", reject);
		proc.stdin.write(JSON.stringify(req) + "\n");
	});
}

test("плагин: без FEDERATION_GIFT_SPOOL файл не появляется, с путём пишется только местный 1059", async () => {
	const dir = mkdtempSync(join(tmpdir(), "gift-spool-"));
	const spool = join(dir, "gift.jsonl");
	try {
		const silent = await askPlugin({}, client(ev(FOREIGN, 1059)));
		assert.equal(silent.action, "accept");
		assert.equal(existsSync(spool), false);
		const written = await askPlugin({ FEDERATION_GIFT_SPOOL: spool }, client(ev(FOREIGN, 1059)));
		assert.equal(written.action, "accept");
		assert.equal(JSON.parse(readFileSync(spool, "utf8")).kind, 1059);
		const before = readFileSync(spool, "utf8");
		const viaIngress = await askPlugin(
			{ FEDERATION_GIFT_SPOOL: spool, FEDERATION_INGRESS_IP: INGRESS },
			ingress(ev(FOREIGN, 1059)),
		);
		assert.equal(viaIngress.action, "accept");
		assert.equal(readFileSync(spool, "utf8"), before);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// AUDIT-EGOROD G1/G4/G5: лимиты, рубильник, статистика.
import { createLimiter, DEFAULT_LIMITS } from "../server/strfry/rate-limit.mjs";

const clientFrom = (ip, pubkey, kind = 1) => ({ type: "new", event: ev(pubkey, kind), sourceType: "IP4", sourceInfo: ip });
const open = { whitelist: new Set(["*"]), peers: null, stopwords: [] };

test("policy.mode = readonly: запись клиентов закрыта одной правкой файла, зеркало и чтение не затронуты", () => {
	const res = decide(clientFrom("203.0.113.1", OWN), { ...open, policy: { mode: "readonly" } });
	assert.equal(res.action, "reject");
	assert.match(res.msg, /read-only/);
	assert.equal(decide(clientFrom("203.0.113.1", OWN), { ...open, policy: { mode: "open" } }).action, "accept");
	assert.equal(decide(mirror(ev(FOREIGN, 30050)), { ...ctx(), policy: { mode: "readonly" } }).action, "accept", "зеркальный поток режим клиентов не трогает");
});

test("лимит на pubkey: превышение -> rate-limited, следующее окно снова открыто", () => {
	const limiter = createLimiter();
	const policy = { limits: { perPubkeyPerMinute: 3 } };
	const at = (t) => decide(clientFrom("203.0.113.1", OWN), { ...open, policy, limiter, now: t });
	assert.deepEqual([at(0).action, at(1).action, at(2).action], ["accept", "accept", "accept"]);
	const denied = at(3);
	assert.equal(denied.action, "reject");
	assert.match(denied.msg, /^rate-limited:/);
	assert.equal(at(61_000).action, "accept", "через минуту окно новое");
});

test("лимит на IP: разные ключи с одного адреса упираются в общий потолок, другой адрес не страдает", () => {
	const limiter = createLimiter();
	const policy = { limits: { perIpPerMinute: 2, perPubkeyPerMinute: 100 } };
	const from = (ip, k, t) => decide(clientFrom(ip, k), { ...open, policy, limiter, now: t }).action;
	assert.deepEqual([from("198.51.100.1", "a".repeat(64), 0), from("198.51.100.1", "b".repeat(64), 1), from("198.51.100.1", "c".repeat(64), 2)], ["accept", "accept", "reject"]);
	assert.equal(from("198.51.100.2", "d".repeat(64), 3), "accept");
});

test("ферма ключей: новых pubkey с одного IP в час не больше лимита; знакомые ключи продолжают писать", () => {
	const limiter = createLimiter();
	const policy = { limits: { newPubkeysPerIpPerHour: 3, perPubkeyPerMinute: 100, perIpPerMinute: 1000 } };
	const key = (i) => String(i).padStart(64, "0");
	const w = (i, t) => decide(clientFrom("198.51.100.9", key(i)), { ...open, policy, limiter, now: t }).action;
	assert.deepEqual([w(1, 0), w(2, 1), w(3, 2)], ["accept", "accept", "accept"]);
	const farm = decide(clientFrom("198.51.100.9", key(4)), { ...open, policy, limiter, now: 3 });
	assert.equal(farm.action, "reject");
	assert.match(farm.msg, /new keys/);
	assert.equal(w(1, 4), "accept", "уже виденный ключ не считается новым");
	assert.equal(w(5, 3_600_001 + 4), "accept", "через час окно сброшено");
});

test("kind 445 не занимает квоту новых аккаунтов и не отвергается ей", () => {
	const limiter = createLimiter();
	const policy = { limits: { newPubkeysPerIpPerHour: 2, perPubkeyPerMinute: 100, perIpPerMinute: 1000 } };
	const key = (prefix, i) => String(i).padStart(64, prefix);
	const ip = "198.51.100.40";
	const send = (pubkey, kind, t) => decide(clientFrom(ip, pubkey, kind), { ...open, policy, limiter, now: t });
	for (let i = 0; i < 5; i++) assert.equal(send(key("a", i), 445, i).action, "accept");
	const afterChat = limiter.drainStats();
	assert.equal(afterChat.newPubkeys, 0, "сообщения не увеличивают newPubkeys");
	assert.equal(afterChat.limitedNewKeys, 0);
	assert.equal(afterChat.accepted, 5);
	assert.equal(send(key("b", 1), 1, 10).action, "accept");
	assert.equal(send(key("b", 2), 0, 11).action, "accept", "kind 0 по-прежнему считается новым аккаунтом");
	const call = send(key("b", 3), 20075, 12);
	assert.equal(call.action, "reject");
	assert.match(call.msg, /new keys/);
	const still = send(key("a", 9), 445, 13);
	assert.equal(still.action, "accept", "новый kind 445 проходит при полной квоте");
	const unnamed = limiter.check({ ip, pubkey: key("b", 4), now: 14, limits: policy.limits });
	assert.equal(unnamed?.reason, "too many new keys from this address", "без kind квота действует");
	const stats = limiter.drainStats();
	assert.equal(stats.newPubkeys, 2);
	assert.equal(stats.limitedNewKeys, 2);
});

test("kind 445 остаётся под поминутными лимитами IP и ключа", () => {
	const limiter = createLimiter();
	const policy = { limits: { perIpPerMinute: 2, perPubkeyPerMinute: 100, newPubkeysPerIpPerHour: 1 } };
	const key = (i) => String(i).padStart(64, "c");
	const from = (i, t) => decide(clientFrom("198.51.100.41", key(i), 445), { ...open, policy, limiter, now: t });
	assert.equal(from(1, 0).action, "accept");
	assert.equal(from(2, 1).action, "accept");
	const ipDenied = from(3, 2);
	assert.equal(ipDenied.action, "reject");
	assert.match(ipDenied.msg, /this address/);
	assert.doesNotMatch(ipDenied.msg, /new keys/);
	const oneKey = createLimiter();
	const keyPolicy = { limits: { perPubkeyPerMinute: 2, perIpPerMinute: 1000, newPubkeysPerIpPerHour: 1 } };
	const same = (t) => decide(clientFrom("198.51.100.42", key(7), 445), { ...open, policy: keyPolicy, limiter: oneKey, now: t });
	assert.equal(same(0).action, "accept");
	assert.equal(same(1).action, "accept");
	const keyDenied = same(2);
	assert.equal(keyDenied.action, "reject");
	assert.match(keyDenied.msg, /this key/);
});

test("лимиты не применяются к Import/Stored и к зеркалу, только к клиентским сокетам", () => {
	const limiter = createLimiter();
	const policy = { limits: { perPubkeyPerMinute: 1 } };
	const imp = { type: "new", event: ev(OWN, 1), sourceType: "Import", sourceInfo: "" };
	for (let i = 0; i < 5; i++) assert.equal(decide(imp, { ...open, policy, limiter }).action, "accept");
});

test("значения по умолчанию рассчитаны на звонки и мобильный CGNAT (не душат честных)", () => {
	assert.ok(DEFAULT_LIMITS.perPubkeyPerMinute >= 300);
	assert.ok(DEFAULT_LIMITS.perIpPerMinute >= 1000);
	assert.ok(DEFAULT_LIMITS.newPubkeysPerIpPerHour >= 30);
});

test("статистика: счётчики копятся и сбрасываются при выдаче", () => {
	const limiter = createLimiter();
	const policy = { limits: { perPubkeyPerMinute: 1 } };
	decide(clientFrom("198.51.100.1", OWN), { ...open, policy, limiter, now: 0 });
	decide(clientFrom("198.51.100.1", OWN), { ...open, policy, limiter, now: 1 });
	const s = limiter.drainStats();
	assert.equal(s.accepted, 1);
	assert.equal(s.limitedPubkey, 1);
	assert.equal(s.newPubkeys, 1);
	assert.equal(limiter.drainStats().accepted, 0);
});

// ---- ТЗ-03: журнал загрузок и whitelist ----
import { JOURNAL_KIND, openKindsOf } from "../server/strfry/write-policy.mjs";

function journalEv(pubkey) {
	return {
		id: "e".repeat(64),
		pubkey,
		kind: JOURNAL_KIND,
		content: "A".repeat(40),
		tags: [["d", "uploads-2026-10-19-abcdef12-1"]],
	};
}

test("журнал загрузок (kind 30076) принимается от ключа вне whitelist — автор пачек производный", () => {
	assert.equal(JOURNAL_KIND, 30076);
	const res = decide(client(journalEv(FOREIGN)), ctx());
	assert.equal(res.action, "accept");
});

test("журнал произвольной формы не принимается, даже от открытого kind", () => {
	const res = decide(client(ev(FOREIGN, JOURNAL_KIND)), ctx());
	assert.equal(res.action, "reject");
	assert.match(res.msg, /journal/);
});

test("исключение только для открытых kind'ов: остальные от ключа вне whitelist по-прежнему отвергаются", () => {
	assert.equal(decide(client(ev(FOREIGN, 1)), ctx()).action, "reject");
	assert.equal(decide(client(ev(FOREIGN, 30075)), ctx()).action, "reject");
});

test("policy.openKinds: пустой список отключает исключение, свой список заменяет умолчание", () => {
	assert.deepEqual(openKindsOf(undefined), [30076]);
	assert.deepEqual(openKindsOf({ openKinds: [] }), []);
	assert.deepEqual(openKindsOf({ openKinds: [30076, 30099, "x"] }), [30076, 30099]);
	assert.equal(decide(client(ev(FOREIGN, JOURNAL_KIND)), ctx({ policy: { openKinds: [] } })).action, "reject");
	assert.equal(decide(client(ev(FOREIGN, 30099)), ctx({ policy: { openKinds: [30099] } })).action, "accept");
});

test("рубильник read-only сильнее исключения: журнал тоже не пишется", () => {
	assert.equal(decide(client(ev(FOREIGN, JOURNAL_KIND)), ctx({ policy: { mode: "readonly" } })).action, "reject");
});

test("лимиты на исключение действуют: открытый kind не обходит rate-limit", () => {
	const limiter = createLimiter();
	const policy = { limits: { perPubkeyPerMinute: 2 } };
	const now = 1_000_000;
	const r = () => decide(client(journalEv(FOREIGN)), ctx({ policy, limiter, now }));
	assert.equal(r().action, "accept");
	assert.equal(r().action, "accept");
	assert.equal(r().action, "reject");
});

test("документ решений контактов (30078, d=ugolok/contact-decisions): никогда не зеркалится, форма проверяется", async () => {
	const { CONTACT_DECISIONS_D, contactDecisionsShapeOK } = await import("../server/strfry/write-policy.mjs");
	assert.ok(NEVER_MIRROR_KINDS.has ? NEVER_MIRROR_KINDS.has(30078) : NEVER_MIRROR_KINDS.includes(30078));
	const content = "A".repeat(200);
	const good = { ...ev(OWN, 30078), content, tags: [["d", CONTACT_DECISIONS_D]] };
	assert.equal(contactDecisionsShapeOK(good), true);
	assert.equal(decide(client(good), ctx()).action, "accept");
	// чужой 30078 из зеркала — не принимается даже если kind в списке пиров
	const peers = { ...PEERS, kinds: [...PEERS.kinds, 30078] };
	assert.equal(decide(mirror({ ...good, pubkey: FOREIGN }), ctx({ peers })).action, "reject");
	// открытые p-теги, лишние теги, открытый JSON — отказ
	for (const bad of [
		{ ...good, tags: [["d", CONTACT_DECISIONS_D], ["p", FOREIGN]] },
		{ ...good, tags: [["d", CONTACT_DECISIONS_D, "extra"]] },
		{ ...good, content: JSON.stringify({ v: 1, peers: { [FOREIGN]: { s: "blocked", at: 1 } } }) },
		{ ...good, content: "" },
	]) {
		const res = decide(client(bad), ctx());
		assert.equal(res.action, "reject");
		assert.match(res.msg, /contact decisions/);
	}
	// другие 30078 (другие d) — правило не касается
	assert.equal(decide(client({ ...ev(OWN, 30078), content: "{}", tags: [["d", "other/app"]] }), ctx()).action, "accept");
});

test("надгробия чатов (30080): не зеркалятся, форма — один d из 64 hex и шифротекст", async () => {
	const { chatTombstoneShapeOK } = await import("../server/strfry/write-policy.mjs");
	assert.equal(NEVER_MIRROR_KINDS.has(30080), true);
	const content = "A".repeat(200);
	const good = { ...ev(OWN, 30080), content, tags: [["d", "ab".repeat(32)]] };
	assert.equal(chatTombstoneShapeOK(good), true);
	assert.equal(decide(client(good), ctx()).action, "accept");
	const peers = { ...PEERS, kinds: [...PEERS.kinds, 30080] };
	assert.equal(decide(mirror({ ...good, pubkey: FOREIGN }), ctx({ peers })).action, "reject");
	for (const bad of [
		{ ...good, tags: [["d", "ab".repeat(32)], ["p", FOREIGN]] },
		{ ...good, tags: [["d", "zz"]] },
		{ ...good, content: JSON.stringify({ v: 1, items: [] }) },
	]) {
		const res = decide(client(bad), ctx());
		assert.equal(res.action, "reject");
		assert.match(res.msg, /chat tombstone/);
	}
});
