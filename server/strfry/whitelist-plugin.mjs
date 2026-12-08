#!/usr/bin/env node
// strfry write-policy plugin — whitelist по event.pubkey (не по NIP-42 authed).
// Обоснование решения — DESIGN.md/CONTRACTS.md, этап 17. Протокол ввода/вывода —
// server/strfry/strfry-src/docs/plugins.md (построчный JSON, stdin/stdout).
// Само решение — write-policy.mjs (чистая функция, GATEWAY-TZ-1.md §2); здесь
// только чтение файлов и ввод/вывод.
import { readFileSync, existsSync, appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { decide, isFederationIngress, localGroupLines, shouldPush, shouldSpoolGift } from "./write-policy.mjs";
import { createLimiter } from "./rate-limit.mjs";
import { forward as forwardToPushBridge } from "./push-forward.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// POLICY_CONF_DIR — каталог с редактируемыми оператором файлами (whitelist.json,
// peers.json, policy.json). В боевом контейнере код смонтирован read-only, а
// конфиги лежат отдельно на хосте и правятся без пересборки (AUDIT-EGOROD G4).
const CONF_DIR = process.env.POLICY_CONF_DIR || HERE;
const WHITELIST_PATH = join(CONF_DIR, "whitelist.json");
const PEERS_PATH = join(CONF_DIR, "peers.json");
const POLICY_PATH = join(CONF_DIR, "policy.json");
const LOCK_PATH = join(CONF_DIR, "policy.lock");
const STOPWORDS_PATH = join(HERE, "../../src/domain/discovery/stopwords.json");

// Э-PUSH, П1.2 — адрес и токен моста push-уведомлений. Деплой-константы (не
// оперативно редактируемый файл, в отличие от whitelist.json/policy.json —
// секрет и адрес контейнера меняются только при перевыкладке), поэтому из
// окружения, читаются один раз при старте процесса плагина, не на каждое
// событие. Обе переменные не заданы — остров без push (ИП6, П1.4 «по
// умолчанию выключен») — forward() сама по себе ничего не делает без них.
const PUSH_BRIDGE_URL = process.env.PUSH_BRIDGE_INTERNAL_URL || "";
const PUSH_BRIDGE_TOKEN = process.env.PUSH_BRIDGE_INTERNAL_TOKEN || "";

// Пустые переменные — остров без федерации: decide() идёт прежним путём.
const FEDERATION_INGRESS_IP = process.env.FEDERATION_INGRESS_IP || "";
const FEDERATION_LOCAL_GROUPS = process.env.FEDERATION_LOCAL_GROUPS || "";
const FEDERATION_OWN_GROUPS = process.env.FEDERATION_OWN_GROUPS || "";
const FEDERATION_GIFT_SPOOL = process.env.FEDERATION_GIFT_SPOOL || "";

function loadOwnGroups() {
	if (!FEDERATION_OWN_GROUPS) return new Set();
	try {
		const raw = JSON.parse(readFileSync(FEDERATION_OWN_GROUPS, "utf8"));
		const list = Array.isArray(raw) ? raw : raw?.groups;
		return new Set((list ?? []).map((h) => String(h)));
	} catch {
		return new Set();
	}
}

const seenLocalH = new Set();

function noteGift(event) {
	if (!shouldSpoolGift(event, FEDERATION_GIFT_SPOOL, false)) return;
	try {
		appendFileSync(FEDERATION_GIFT_SPOOL, JSON.stringify(event) + "\n");
	} catch (e) {
		process.stderr.write(`[policy] spool 1059: ${e?.message}\n`);
	}
}

function noteLocalGroups(event) {
	if (!FEDERATION_LOCAL_GROUPS) return;
	for (const line of localGroupLines(event, Math.floor(Date.now() / 1000))) {
		let h;
		try {
			h = JSON.parse(line).h;
		} catch {
			continue;
		}
		if (!h || seenLocalH.has(h)) continue;
		try {
			appendFileSync(FEDERATION_LOCAL_GROUPS, line + "\n");
			seenLocalH.add(h);
		} catch (e) {
			process.stderr.write(`[policy] журнал местных групп: ${e?.message}\n`);
		}
	}
}

function loadWhitelist() {
	try {
		const raw = JSON.parse(readFileSync(WHITELIST_PATH, "utf8"));
		return new Set(raw.map((pubkey) => pubkey.toLowerCase()));
	} catch {
		return new Set();
	}
}

// GATEWAY-TZ-1.md §2/§4. Политика приёма зеркального потока. Перечитываем на
// каждое событие — тот же приём, что whitelist.json: пира отключают правкой
// файла без перезапуска strfry. Нет файла / битый JSON → null → зеркало
// отвергается целиком (сегодняшнее поведение установки без пиров).
function loadPeers() {
	try {
		return JSON.parse(readFileSync(PEERS_PATH, "utf8"));
	} catch {
		return null;
	}
}

// CONTRACTS.md §DISCOVERY, T7/T8 — strfry поддерживает РОВНО ОДИН write-policy
// плагин, поэтому словарный фильтр — здесь же, в цепочке с whitelist, а не
// отдельным вторым плагином. Декоративен для клиента-нарушителя (тот отправит
// kind 30073 напрямую, минуя приложение), но это единственная точка на СВОЁМ
// реле, которую нарушитель не контролирует. Перечитываем на каждое событие —
// тот же приём, что loadWhitelist (правка файла без перезапуска strfry).
function loadStopwords() {
	try {
		return JSON.parse(readFileSync(STOPWORDS_PATH, "utf8"));
	} catch {
		return [];
	}
}

// AUDIT-EGOROD G4: policy.json — { "mode": "open" | "readonly", "limits": {...} }.
// Нет файла / битый JSON → значения по умолчанию (открыто, лимиты по умолчанию).
function loadPolicy() {
	let policy = {};
	try {
		policy = JSON.parse(readFileSync(POLICY_PATH, "utf8"));
	} catch {
		// нет файла / битый JSON — значения по умолчанию
	}
	// policy.lock — маркер, который ставит сторож диска (scripts/island-watchdog.sh):
	// файл существует → запись закрыта, JSON править не нужно (на хосте нет ни Node,
	// ни jq). Снимается вручную: island-watchdog.sh --release.
	if (existsSync(LOCK_PATH)) return { ...policy, mode: "readonly" };
	return policy;
}

const limiter = createLimiter();

// AUDIT-EGOROD G5: раз в 5 минут — строка со счётчиками в stderr (журнал
// контейнера). Всплеск newPubkeys/limited* — признак атаки. Молчит, если ничего
// не происходило.
const STATS_INTERVAL_MS = 5 * 60 * 1000;
const statsTimer = setInterval(() => {
	const s = limiter.drainStats();
	if (s.accepted + s.limitedPubkey + s.limitedIp + s.limitedNewKeys + s.newPubkeys > 0) {
		process.stderr.write(`[policy-stats] ${JSON.stringify({ at: new Date().toISOString(), windowMinutes: 5, ...s })}\n`);
	}
}, STATS_INTERVAL_MS);
statsTimer.unref();

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });

rl.on("line", (line) => {
	let req;
	try {
		req = JSON.parse(line);
	} catch {
		return;
	}
	if (req.type !== "new") return;

	// Перечитываем whitelist на каждое событие — простой файл, не нагрузочный
	// сценарий для локального/self-hosted relay; исключает рассинхронизацию
	// после правки whitelist.json без перезапуска strfry. "*" — allow-all,
	// дефолт локального dev-relay (см. whitelist.json); deny-by-default
	// (конкретный список без "*") — рабочий режим для проверки самого
	// механизма (AC-14, этап 17), переключается правкой файла, не кода.
	// Сбой самого лимитера (не решения по whitelist) не должен останавливать
	// запись всего relay: лимиты — защитный слой, а не источник истины.
	let res;
	try {
		res = decide(req, { whitelist: loadWhitelist(), peers: loadPeers(), stopwords: loadStopwords, policy: loadPolicy(), limiter, federation: { ingressIP: FEDERATION_INGRESS_IP, ownGroups: loadOwnGroups() } });
	} catch (e) {
		process.stderr.write(`[policy] ошибка политики, событие ${req.event?.id} пропущено без лимитов: ${e?.message}\n`);
		res = decide(req, { whitelist: loadWhitelist(), peers: loadPeers(), stopwords: loadStopwords, federation: { ingressIP: FEDERATION_INGRESS_IP, ownGroups: loadOwnGroups() } });
	}

	// Э-PUSH П0.3(Б)/П1.2 — пересылка мосту СТРОГО после того, как res уже
	// посчитан, и без ожидания (forward() не возвращает промис вызывающему,
	// см. push-forward.mjs). Только для принятых событий — отклонённое relay
	// не сохраняет и никому не доставит, уведомлять о нём нечего. Зеркальный
	// поток (isMirrorSource) тоже проходит сюда естественным образом: gift
	// wrap/MLS/звонки в NEVER_MIRROR_KINDS и с зеркала не приходят вовсе, так
	// что двойной push из двух islands на одно и то же событие не возникает.
	// Догон 445 не будит push: иначе 30 дней чужих сообщений станут пачкой уведомлений.
	// Свежий 1059 с федеративного входа будит push один раз: повтор того же id плагин не вызывает.
	// Местный 445 дописывает h в журнал (источник b). Местный 1059 — в spool, если задан путь.
	if (res.action === "accept") {
		const ingress = isFederationIngress(req, FEDERATION_INGRESS_IP);
		if (shouldPush(req.event?.kind, ingress)) {
			forwardToPushBridge(req.event, { url: PUSH_BRIDGE_URL, token: PUSH_BRIDGE_TOKEN });
		}
		if (!ingress && (req.sourceType === "IP4" || req.sourceType === "IP6")) {
			if (req.event?.kind === 445) noteLocalGroups(req.event);
			if (req.event?.kind === 1059) noteGift(req.event);
		}
	}

	process.stdout.write(JSON.stringify(res) + "\n");
});
