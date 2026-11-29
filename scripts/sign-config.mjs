#!/usr/bin/env node
// Подпись и проверка config.signed.json — инструмент ВЛАДЕЛЬЦА, запускается на его Mac, не на VPS.
// Приватные ключи в репозиторий и на сервер не попадают: keygen пишет ключ в каталог ВНЕ репозитория
// (в репозитории откажется), права 0600; backup-ключ после создания уносится на офлайн-носитель.
//
//   node scripts/sign-config.mjs keygen --name primary|backup --out ~/ugolok-keys [--register deploy/config-keys.json] [--passphrase-env VAR]
//   node scripts/sign-config.mjs sign   --key FILE --in deploy/config.prod.json --audience ugolok.tech --out deploy/config.prod.signed.json
//                                       [--ttl 60d] [--prev FILE] [--seq N] [--issued-at ISO|секунды] [--mirrors url,url] [--revoke kid,kid] [--passphrase-env VAR]
//   node scripts/sign-config.mjs verify FILE [--keys deploy/config-keys.json] [--audience ugolok.tech] [--match config.json] [--now ISO] [--warn-days 14] [--fail-days 3]
//   node scripts/sign-config.mjs show   FILE
//
// Формат и проверка — те же, что у клиента (src/domain/settings/signed-config.js): verify вызывает клиентский код.
// Коды выхода verify: 0 — годен; 1 — не прошёл проверку; 3 — годен, но истекает раньше --fail-days.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { b64urlEncode, bytesToHex, hexToBytes, kidOf, signingBytes, verifySignedConfig } from "../src/domain/settings/signed-config.js";
import { parseConfigKeys } from "../src/domain/settings/config-keys.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_KEYS_FILE = resolve(ROOT, "deploy/config-keys.json");
const DAY = 24 * 3600;

export function parseDuration(text) {
	const m = /^(\d+)(d|h)$/.exec(String(text ?? ""));
	if (!m) throw new Error(`срок «${text}» не разобран (ожидаю 60d или 12h)`);
	const n = Number(m[1]);
	if (n <= 0) throw new Error("срок должен быть больше нуля");
	return m[2] === "d" ? n * DAY : n * 3600;
}

export function publicRawOf(keyObject) {
	const jwk = createPublicKey(keyObject).export({ format: "jwk" });
	return new Uint8Array(Buffer.from(jwk.x, "base64url"));
}

export function loadPrivateKey(file, passphrase) {
	const pem = readFileSync(file, "utf8");
	return createPrivateKey(passphrase ? { key: pem, passphrase } : pem);
}

// Подписывает payload (объект) приватным ключом. Возвращает текст конверта (JSON + перевод строки).
export function buildSignedText(payload, privateKey) {
	const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
	const sig = edSign(null, Buffer.from(signingBytes(payloadBytes)), privateKey);
	const kid = kidOf(publicRawOf(privateKey));
	const env = { v: 1, payload: b64urlEncode(payloadBytes), sigs: [{ kid, alg: "Ed25519", sig: b64urlEncode(new Uint8Array(sig)) }] };
	return { text: JSON.stringify(env, null, 2) + "\n", kid };
}

export function decodePayload(text) {
	const env = JSON.parse(text);
	return JSON.parse(Buffer.from(env.payload, "base64url").toString("utf8"));
}

function parseArgs(argv) {
	const args = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith("--")) {
			const name = a.slice(2);
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("--")) args[name] = true;
			else {
				args[name] = next;
				i++;
			}
		} else args._.push(a);
	}
	return args;
}

function need(args, name) {
	if (typeof args[name] !== "string") throw new Error(`нужен параметр --${name}`);
	return args[name];
}

function expandHome(p) {
	return p.startsWith("~/") ? resolve(process.env.HOME ?? "", p.slice(2)) : p;
}

function insideRepo(path) {
	let real = resolve(path);
	// каталога может ещё не быть — идём к ближайшему существующему родителю
	let probe = real;
	while (!existsSync(probe)) probe = dirname(probe);
	real = resolve(realpathSync(probe), relative(probe, real));
	const rel = relative(realpathSync(ROOT), real);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readJson(file) {
	return JSON.parse(readFileSync(file, "utf8"));
}

function fmtDate(sec) {
	return new Date(sec * 1000).toISOString().replace(".000Z", "Z");
}

function diffConfig(prev, next) {
	const lines = [];
	const keys = new Set([...Object.keys(prev ?? {}), ...Object.keys(next ?? {})]);
	for (const k of [...keys].sort()) {
		const a = JSON.stringify(prev?.[k]);
		const b = JSON.stringify(next?.[k]);
		if (a === b) continue;
		lines.push(a === undefined ? `  + ${k}` : b === undefined ? `  - ${k}` : `  ~ ${k}`);
	}
	return lines;
}

export function cmdKeygen(args, log = console.log) {
	const name = need(args, "name");
	if (name !== "primary" && name !== "backup") throw new Error("--name: primary или backup");
	const outDir = resolve(expandHome(need(args, "out")));
	if (insideRepo(outDir)) throw new Error(`каталог ${outDir} внутри репозитория — приватный ключ туда класть нельзя`);
	mkdirSync(outDir, { recursive: true, mode: 0o700 });
	const file = resolve(outDir, `ugolok-config-${name}.key.pem`);
	if (existsSync(file)) throw new Error(`${file} уже есть — не перезаписываю (потеря ключа = потеря подписи)`);
	const passphrase = typeof args["passphrase-env"] === "string" ? process.env[args["passphrase-env"]] : undefined;
	if (typeof args["passphrase-env"] === "string" && !passphrase) throw new Error(`переменная ${args["passphrase-env"]} пуста`);
	const { privateKey } = generateKeyPairSync("ed25519");
	const pem = privateKey.export(passphrase ? { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase } : { type: "pkcs8", format: "pem" });
	writeFileSync(file, pem, { mode: 0o600 });
	chmodSync(file, 0o600);
	const pub = publicRawOf(privateKey);
	const entry = { name, role: name, pub: bytesToHex(pub), kid: kidOf(pub) };
	log(`ключ: ${file} (права 0600${passphrase ? ", зашифрован парольной фразой" : ", БЕЗ парольной фразы — лучше --passphrase-env"})`);
	log(`публичный ключ: ${entry.pub}`);
	log(`kid: ${entry.kid}`);
	if (name === "backup") log("backup-ключ: перенесите на офлайн-носитель и удалите с этого компьютера; для обычной подписи он не нужен.");
	if (typeof args.register === "string") {
		const regFile = resolve(args.register);
		const doc = existsSync(regFile) ? readJson(regFile) : { keys: [], mirrors: [] };
		doc.keys = (doc.keys ?? []).filter((k) => k.role !== name || k.placeholder !== true);
		doc.keys = doc.keys.filter((k) => k.pub !== entry.pub);
		doc.keys.push(entry);
		writeFileSync(regFile, JSON.stringify(doc, null, "\t") + "\n");
		log(`публичный ключ записан в ${regFile} — закоммитьте этот файл`);
	}
	return entry;
}

export function cmdSign(args, log = console.log, now = Date.now()) {
	const keyFile = resolve(expandHome(need(args, "key")));
	const inFile = resolve(need(args, "in"));
	const outFile = resolve(need(args, "out"));
	const audience = need(args, "audience");
	const ttl = parseDuration(typeof args.ttl === "string" ? args.ttl : "60d");
	const passphrase = typeof args["passphrase-env"] === "string" ? process.env[args["passphrase-env"]] : undefined;
	const privateKey = loadPrivateKey(keyFile, passphrase);
	const config = readJson(inFile);
	if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`${inFile}: ожидаю JSON-объект`);
	const prevFile = typeof args.prev === "string" ? resolve(args.prev) : outFile;
	let prevPayload = null;
	if (existsSync(prevFile)) {
		try {
			prevPayload = decodePayload(readFileSync(prevFile, "utf8"));
		} catch {
			throw new Error(`${prevFile}: не удалось прочитать прежний подписанный файл — укажите --seq явно`);
		}
	}
	const seq = typeof args.seq === "string" ? Number(args.seq) : (prevPayload?.seq ?? 0) + 1;
	if (!Number.isInteger(seq) || seq < 1) throw new Error("seq должен быть целым ≥ 1");
	if (prevPayload && seq <= prevPayload.seq) throw new Error(`seq ${seq} не больше прежнего ${prevPayload.seq} — клиенты отвергнут как откат`);
	let issuedAt = Math.floor(now / 1000);
	if (typeof args["issued-at"] === "string") {
		const v = args["issued-at"];
		issuedAt = /^\d+$/.test(v) ? Number(v) : Math.floor(Date.parse(v) / 1000);
		if (!Number.isFinite(issuedAt)) throw new Error("--issued-at не разобран");
	}
	let mirrors = [];
	if (typeof args.mirrors === "string") mirrors = args.mirrors.split(",").map((s) => s.trim()).filter(Boolean);
	else if (existsSync(DEFAULT_KEYS_FILE)) mirrors = readJson(DEFAULT_KEYS_FILE).mirrors ?? [];
	const revoke = typeof args.revoke === "string" ? args.revoke.split(",").map((s) => s.trim()).filter(Boolean) : [];
	const payload = { format: 1, audience, seq, issuedAt, expiresAt: issuedAt + ttl, config, configMirrors: mirrors, revokedKids: revoke };
	const { text, kid } = buildSignedText(payload, privateKey);
	mkdirSync(dirname(outFile), { recursive: true });
	writeFileSync(outFile, text);
	log(`подписано ключом ${kid}: ${outFile}`);
	log(`  audience ${audience}, seq ${seq}, выпущен ${fmtDate(issuedAt)}, истекает ${fmtDate(payload.expiresAt)}`);
	const changes = diffConfig(prevPayload?.config, config);
	log(changes.length ? "изменения config относительно прежнего:\n" + changes.join("\n") : "config без изменений относительно прежнего");
	if (revoke.length) log(`отозваны kid: ${revoke.join(", ")} (клиент запомнит отзыв, только если подпись backup-ключа)`);
	return { outFile, kid, seq };
}

function deepEqual(a, b) {
	if (a === b) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
	const ka = Object.keys(a);
	const kb = Object.keys(b);
	return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

export async function cmdVerify(args, log = console.log, now = Date.now()) {
	const file = resolve(args._[1] ?? "");
	const keysFile = resolve(typeof args.keys === "string" ? args.keys : process.env.UGOLOK_CONFIG_KEYS || DEFAULT_KEYS_FILE);
	const keys = parseConfigKeys(readJson(keysFile).keys);
	if (keys.length === 0) {
		log(`в ${keysFile} нет настоящих публичных ключей (только placeholder) — проверять нечем`);
		return 1;
	}
	const at = typeof args.now === "string" ? Date.parse(args.now) : now;
	const res = await verifySignedConfig(readFileSync(file, "utf8"), { keys, now: at, audience: typeof args.audience === "string" ? args.audience : "" });
	if (!res.ok) {
		log(`НЕ ПРОШЁЛ: ${res.reason}`);
		return 1;
	}
	const m = res.meta;
	if (typeof args.match === "string") {
		const expected = readJson(resolve(args.match));
		if (!deepEqual(res.config, expected)) {
			log(`НЕ СОВПАДАЕТ: config внутри подписи отличается от ${args.match} — перевыпустите подпись (sign --in ...)`);
			return 1;
		}
	}
	const daysLeft = (m.expiresAt * 1000 - at) / (DAY * 1000);
	log(`OK: kid ${m.kids.join(",")}, audience ${m.audience}, seq ${m.seq}, выпущен ${fmtDate(m.issuedAt)}, истекает ${fmtDate(m.expiresAt)} (осталось ${daysLeft.toFixed(1)} сут.)${m.stale ? " — ПРОСРОЧЕН, но в пределах grace" : ""}`);
	const warn = Number(args["warn-days"] ?? 14);
	const fail = Number(args["fail-days"] ?? 3);
	if (daysLeft < fail) {
		log(`ОШИБКА: осталось меньше ${fail} сут. — перевыпустите подпись`);
		return 3;
	}
	if (daysLeft < warn) log(`ВНИМАНИЕ: осталось меньше ${warn} сут. — пора перевыпустить подпись`);
	return 0;
}

export function cmdShow(args, log = console.log) {
	const file = resolve(args._[1] ?? "");
	const env = readJson(file);
	const payload = decodePayload(readFileSync(file, "utf8"));
	log(`kid подписей: ${(env.sigs ?? []).map((s) => s.kid).join(", ")}`);
	log(`выпущен ${fmtDate(payload.issuedAt)}, истекает ${fmtDate(payload.expiresAt)}`);
	log(JSON.stringify(payload, null, 2));
}

export async function main(argv, log = console.log) {
	const args = parseArgs(argv);
	const cmd = args._[0];
	try {
		if (cmd === "keygen") cmdKeygen(args, log);
		else if (cmd === "sign") cmdSign(args, log);
		else if (cmd === "verify") return await cmdVerify(args, log);
		else if (cmd === "show") cmdShow(args, log);
		else {
			log("команды: keygen | sign | verify | show — см. комментарий в начале scripts/sign-config.mjs");
			return 2;
		}
		return 0;
	} catch (err) {
		console.error(`sign-config: ${err.message}`);
		return 2;
	}
}

// Запуск как CLI. Сравниваем через realpath: при запуске по симлинку тот же файл иначе «не узнан»,
// main() молча не выполнился бы, а процесс завершился бы кодом 0 — для verify в деплое это ложное «годен».
function isEntrypoint() {
	if (!process.argv[1]) return false;
	try {
		return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
	} catch {
		return false;
	}
}

if (isEntrypoint()) {
	main(process.argv.slice(2)).then((code) => process.exit(code));
}
