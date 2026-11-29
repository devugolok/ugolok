import { useState, useEffect, useRef } from "preact/hooks";
import { BUILD_HASH, BUILD_DEFAULT_RELAYS as DEFAULT_RELAYS } from "../../config.js";
import { getPlatform } from "../../platform/index.js";
import { db } from "../../core/store/database.js";
import { validateEventId } from "../../domain/events/validators.js";
import { mergeEvent } from "../../core/sync/g-set.js";
import { lwwWinner } from "../../core/sync/lww.js";
import { enqueue, listPending, markSent } from "../../core/store/outbox.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { mnemonicToPrivateKey } from "../../core/crypto/mnemonic.js";
import { getPublicKey } from "../../core/crypto/keys.js";
import { deriveMasterSecret, deriveDbKey, opaqueDTag } from "../../core/crypto/derivation.js";
import { encryptAndStore, decryptPrivateKey } from "../../core/crypto/keystore.js";
import { generateSecretKey, getPublicKey as nostrGetPublicKey } from "nostr-tools/pure";
import { sign, verify } from "../../core/crypto/sign.js";
import { encrypt as nip44Encrypt, decrypt as nip44Decrypt } from "../../core/crypto/nip44.js";
import { wrap as nip59Wrap, unwrap as nip59Unwrap } from "../../core/crypto/nip59.js";
import * as Comlink from "comlink";
import CryptoWorker from "../../workers/crypto.worker.js?worker&inline";
import { createRelayConnection } from "../../core/transport/relay-pool.js";
import { createPublisher } from "../../core/transport/publisher.js";
import { runBootstrap } from "../../core/sync/bootstrap.js";
import { startIncrementalSync } from "../../core/sync/incremental-sync.js";
import { buildProfileEvent } from "../../domain/identity/profile.js";
import { buildRelayListEvent } from "../../domain/identity/relay-list.js";
import ConnectionEndpoints from "../components/connection-endpoints.jsx";
import { RelayRoutes, routeReportLines } from "./diagnostics-routes.jsx";
import { ConfigSource, configReportLines } from "./diagnostics-config.jsx";
import { useConfigMeta, useEndpointRoutes, useRelayStatus, useDeviceStorage, useBootLog, formatBytes, isRelayUp, RELAY_MEASURE_TIMEOUT_MS } from "../signals/diagnostics.js";
import { checking, ok, okText, muted, progress, fail, statusText, statusTone, worstStatus, transportTone, transportLabel, bootLineTime, bootLineText, transportMachineLines, selfCheckRelayUrl, readServiceWorkerStatus, checkError, okDetailKey } from "./diagnostics-status.js";
import {
	isTraceEnabled,
	setTraceEnabled,
	getTraceStats,
	downloadTraceFile,
	downloadCallChainFile,
	copyTraceToClipboard,
	shareTraceIfAvailable,
	clearTrace,
} from "../../core/diag/call-trace.js";
import {
	isDeliveryTraceEnabled,
	setDeliveryTraceEnabled,
	getDeliveryTraceStats,
	downloadDeliveryTraceFile,
	copyDeliveryTraceToClipboard,
	clearDeliveryTrace,
	clipIdentityFields,
} from "../../core/diag/delivery-trace.js";
import { fromEncryptedRow } from "../../core/store/encrypted-table.js";
import Screen from "../components/screen.jsx";
import { currentUser, privKeySig, dbKeySig } from "../signals/auth.js";
import { profiles, collectContactDiagnosticsLines } from "../signals/contacts.js";
import { personLabel } from "../person-label.js";
import { listDesyncedChats, recreateChatConversation } from "../../domain/messaging/chat.js";
import { publishToContact, fetchDeviceKeyPackages, refreshGroupMessageSubscription, getTransportMachines, transportStatus, getRelayMembers } from "../signals/transport.js";
import { t, tPlural } from "../signals/i18n.js";
import IconGlobe from "../icons/globe.jsx";
import IconServer from "../icons/server.jsx";
import IconShield from "../icons/shield.jsx";
import IconChevronDown from "../icons/chevron-down.jsx";
import StateJournal from "./diagnostics-journal.jsx";
import { getStateJournal } from "../../core/diag/state-journal.js";
import { journalReportLines, serviceName, stateTone, stateLabel } from "./diagnostics-journal-format.js";
import { serviceHealth, SERVICE_KINDS } from "../signals/service-health-core.js";

// Подсказки «зачем нужен API» на экран не выводились (поле hint нигде не читалось) — оставлены
// комментариями. Название API не переводится: это имя технологии.
function envChecks() {
	return [
		// Web Crypto и Service Worker требуют безопасного контекста; file:// не пройдёт.
		["Secure Context", window.isSecureContext, true],
		// На нём стоит весь крипто-слой (NIP-44, MLS).
		["Web Crypto (crypto.subtle)", !!(window.crypto && window.crypto.subtle), true],
		// Единственное хранилище больше 100 МБ (Dexie).
		["IndexedDB", "indexedDB" in window, true],
		// Транспорт к реле.
		["WebSocket", "WebSocket" in window, true],
		// Офлайн-режим и версионированный кэш.
		["Service Worker API", "serviceWorker" in navigator, true],
		// Голосовые сообщения; не критично.
		["MediaRecorder", "MediaRecorder" in window, false],
	].map(([label, ok, critical]) => ({ label, ok, critical }));
}

// Асинхронная проверка при открытии экрана: результат не пишется в состояние, если экран уже
// закрыли (раньше ни у одной проверки, кроме кэша, такого флага не было).
function useAsyncCheck(run) {
	const [state, set] = useState(checking);
	useEffect(() => {
		let cancelled = false;
		const safeSet = (v) => {
			if (!cancelled) set(v);
		};
		Promise.resolve()
			.then(() => run(safeSet))
			.then((v) => v && safeSet(v))
			.catch((e) => safeSet(fail(e)));
		return () => {
			cancelled = true;
		};
	}, []);
	return state;
}

// Подпись «Скопировано» гаснет через 2 с; таймер снимается при закрытии экрана.
function useFlash() {
	const [value, setValue] = useState(null);
	const timer = useRef(null);
	useEffect(() => () => clearTimeout(timer.current), []);
	function flash(v) {
		clearTimeout(timer.current);
		setValue(v);
		timer.current = setTimeout(() => setValue(null), 2000);
	}
	return [value, flash];
}

function useServiceWorker() {
	const [state, set] = useState(checking);
	useEffect(() => {
		// Э1/§4.2, найдено живьём (владелец, Mac mini, Э3, 2026-09-27) — та же
		// история, что main.jsx's основная регистрация SW (уже гейтится
		// __TARGET__==="web"): эта, ОТДЕЛЬНАЯ регистрация на экране Диагностики
		// была пропущена при том фиксе. На tauri:// (и capacitor://) страница
		// грузится не по http(s), register() бросает "protocol must be HTTP or
		// HTTPS" — в нативных режимах SW не эмитится и не регистрируется вовсе.
		if (typeof __TARGET__ !== "undefined" && __TARGET__ !== "web") return set(muted("diagnostics.status.nativeShell"));
		if (!("serviceWorker" in navigator)) return set(muted("diagnostics.status.unsupported"));
		if (import.meta.env.DEV) return set(muted("diagnostics.status.skippedDev"));
		let cancelled = false;
		// Только читаем регистрацию main.jsx — не регистрируем заново (readServiceWorkerStatus).
		readServiceWorkerStatus(navigator.serviceWorker)
			.then((st) => !cancelled && set(st))
			.catch((e) => !cancelled && set(fail(e)));
		return () => {
			cancelled = true;
		};
	}, []);
	return state;
}

function useDatabaseStatus() {
	return useAsyncCheck(async () => {
		await db.open();
		return okText("diagnostics.status.dbOpen", { count: db.tables.length });
	});
}

function useCacheStatus() {
	const [state, set] = useState(checking);
	useEffect(() => {
		// Тот же гейт, что у проверки Service Worker выше. В оболочке Android
		// кэш ugolok-cache-* не создаётся, и экран 4 с писал «кэш не создан
		// за отведённое время» (NAY-77, диагностика телефона).
		if (typeof __TARGET__ !== "undefined" && __TARGET__ !== "web") return set(muted("diagnostics.status.nativeShell"));
		if (!("caches" in window)) return set(muted("diagnostics.status.unsupported"));
		if (import.meta.env.DEV) return set(muted("diagnostics.status.skippedDev"));
		let cancelled = false;
		(async () => {
			for (let i = 0; i < 20; i++) {
				const keys = await caches.keys();
				const match = keys.find((k) => k.startsWith("ugolok-cache-"));
				if (match) {
					const cache = await caches.open(match);
					const cachedKeys = await cache.keys();
					if (cancelled) return;
					if (cachedKeys.length > 0) {
						set(okText("diagnostics.status.cacheReady", { name: match, count: cachedKeys.length }));
					} else {
						set(fail("diagnostics.status.cacheEmpty", { name: match }));
					}
					return;
				}
				await new Promise((r) => setTimeout(r, 200));
			}
			if (!cancelled) set(fail("diagnostics.status.cacheTimeout"));
		})().catch((e) => !cancelled && set(fail(e)));
		return () => { cancelled = true; };
	}, []);
	return state;
}

function useCoreLogicStatus() {
	return useAsyncCheck(async () => {
		const knownVector = {
			pubkey: "0".repeat(64),
			created_at: 1700000000,
			kind: 1,
			tags: [],
			content: "diagnostics-self-check",
			id: "33e86c5abb6f63c5ddb082aaf603171c2532d8e886710c491f02111c1f3697d3",
		};
		if (!validateEventId(knownVector)) {
			throw checkError("diagnostics.selfCheck.eventIdVector");
		}
		if (validateEventId({ ...knownVector, content: "испорчено" })) {
			throw checkError("diagnostics.selfCheck.eventIdTamper");
		}

		const synthetic = {
			id: "diag-selfcheck-" + Date.now(),
			pubkey: "0".repeat(64),
			created_at: 1,
			kind: 1059,
			tags: [],
			content: "",
			sig: "s",
		};
		const r1 = await mergeEvent(synthetic);
		const r2 = await mergeEvent(synthetic);
		await db.table("events").where("id").equals(synthetic.id).delete();
		if (!r1.added || r2.added) {
			throw checkError("diagnostics.selfCheck.mergeIdempotent");
		}

		// При равном created_at остаётся МЕНЬШИЙ id — как strfry (core/sync/lww.js). Проверка
		// ждала больший и после той правки показывала ложную «ошибку» на каждом устройстве.
		const a = { id: "aaa", created_at: 500 };
		const b = { id: "bbb", created_at: 500 };
		const c = { id: "ccc", created_at: 501 };
		if (lwwWinner(a, b) !== a || lwwWinner(b, a) !== a || lwwWinner(a, c) !== c) {
			throw checkError("diagnostics.selfCheck.lwwTiebreak");
		}

		return ok("validateEventId, mergeEvent, lwwWinner");
	});
}

function useOutboxStatus() {
	return useAsyncCheck(async () => {
		const diagEventId = "diag-selfcheck-" + Date.now();
		const diagDbKey = crypto.getRandomValues(new Uint8Array(32));
		const seq = await enqueue({ id: diagEventId, kind: 0, tags: [], content: "", sig: "", pubkey: "", created_at: 0 }, diagDbKey);
		const pendingBefore = await listPending(diagDbKey);
		if (!pendingBefore.some((r) => r.seq === seq)) {
			throw checkError("diagnostics.selfCheck.enqueueMissing");
		}
		await markSent(seq);
		const pendingAfter = await listPending(diagDbKey);
		if (pendingAfter.some((r) => r.seq === seq)) {
			throw checkError("diagnostics.selfCheck.markSentPending");
		}
		await db.table("outbox").delete(seq);
		return ok("enqueue, listPending, markSent");
	});
}

// TZ-diag-trace.md §1/§5 — тумблер живёт в sessionStorage (call-trace.js),
// не в этом хуке; recount по клику, не по таймеру (тот же принцип, что
// useRelayStatus выше: "автообновление раз в N секунд — чистый вред").
function useCallTrace() {
	const [enabled, setEnabled] = useState(isTraceEnabled());
	const [stats, setStats] = useState(getTraceStats());
	const [copyState, setCopyState] = useFlash(); // null | "copied" | "unavailable"

	function refresh() {
		setStats(getTraceStats());
	}

	useEffect(refresh, []);

	// Пока запись включена, счётчик на экране должен догонять звонок.
	// Иначе «скачать» остаётся серой, хотя строки уже есть (NAY-75).
	useEffect(() => {
		if (!enabled) return undefined;
		refresh();
		const id = setInterval(refresh, 1000);
		return () => clearInterval(id);
	}, [enabled]);

	function toggle() {
		const next = !enabled;
		setTraceEnabled(next);
		setEnabled(next);
		refresh();
	}

	async function copy() {
		const copied = await copyTraceToClipboard();
		setCopyState(copied ? "copied" : "unavailable");
	}

	function clear() {
		clearTrace();
		refresh();
	}

	return { enabled, stats, toggle, download: downloadTraceFile, copy, copyState, share: shareTraceIfAvailable, clear, canShare: typeof navigator !== "undefined" && typeof navigator.share === "function" };
}

// Этап 0 (PROCESS-DOCS/AUDIT/MESSAGE-DELIVERY-TZ.md, З0.1) — тот же приём,
// что useCallTrace выше, для журнала доставки 1:1 сообщений (delivery-trace.js).
function useDeliveryTrace() {
	const [enabled, setEnabled] = useState(isDeliveryTraceEnabled());
	const [stats, setStats] = useState(getDeliveryTraceStats());
	const [copyState, setCopyState] = useFlash();

	function refresh() {
		setStats(getDeliveryTraceStats());
	}

	useEffect(refresh, []);

	function toggle() {
		const next = !enabled;
		setDeliveryTraceEnabled(next);
		setEnabled(next);
	}

	async function copy() {
		const copied = await copyDeliveryTraceToClipboard();
		setCopyState(copied ? "copied" : "unavailable");
	}

	function clear() {
		clearDeliveryTrace();
		refresh();
	}

	return { enabled, stats, toggle, download: downloadDeliveryTraceFile, copy, copyState, clear };
}

// Этап 0, З0.2 — снимок состояния доставки: messages/pendingOutgoingMessages/
// outbox/mlsGroups/processedGroupEvents + navigator.locks.query(). Текст
// сообщений и MLS-состояние (сериализованный ClientState) НИКОГДА не входят
// в снимок — только мета, нужная для диагностики "где застряло", не содержимое
// переписки (см. З0.2 явно: "без текста", "без state").
async function buildDeliverySnapshot(ownerPubkey, dbKey) {
	const stripFields = (row, fields) => {
		const copy = { ...row };
		for (const f of fields) delete copy[f];
		return copy;
	};

	const messages = (await db.table("messages").where("ownerPubkey").equals(ownerPubkey).toArray())
		.map((r) => fromEncryptedRow(r, dbKey))
		.map((r) => stripFields(r, ["text", "attachments"]));

	// Таблица не индексирована по голому ownerPubkey (только составные ключи) —
	// диагностический снимок, не горячий путь, полный toCollection().filter() приемлем.
	const pendingOutgoingMessages = (await db.table("pendingOutgoingMessages").toCollection().filter((r) => r.ownerPubkey === ownerPubkey).toArray())
		.map((r) => fromEncryptedRow(r, dbKey))
		.map((r) => stripFields(r, ["text", "attachments"]));

	const outbox = (await db.table("outbox").toArray()).map((r) => stripFields(r, ["event"]));

	const mlsGroups = (await db.table("mlsGroups").where("ownerPubkey").equals(ownerPubkey).toArray())
		.map((r) => fromEncryptedRow(r, dbKey))
		.map((r) => stripFields(r, ["state"]));

	const processedGroupEventsCount = await db.table("processedGroupEvents").where("ownerPubkey").equals(ownerPubkey).count();

	// Этап 3 (MESSAGE-DELIVERY-TZ.md, З3.6) — "потеря сообщения должна быть
	// видимой": окончательно недоставленные (TTL буфера истёк без единого
	// успеха) события теперь тоже часть снимка, не только console.warn.
	const undeliverable = (await db.table("undeliverable").where("ownerPubkey").equals(ownerPubkey).toArray()).map((r) => fromEncryptedRow(r, dbKey));

	let locks = null;
	try {
		if (typeof navigator !== "undefined" && navigator.locks?.query) locks = await navigator.locks.query();
	} catch {
		locks = null;
	}

	return clipIdentityFields({
		exportedAt: new Date().toISOString(),
		ownerPubkey,
		messages,
		pendingOutgoingMessages,
		outbox,
		mlsGroups,
		processedGroupEventsCount,
		undeliverable,
		locks,
	});
}

// Этап 3 (MESSAGE-DELIVERY-TZ.md, З3.6) — счётчик виден на экране сразу, не
// только через выгрузку снимка: "потеря сообщения должна быть видимой", не
// закопанной в JSON, который ещё нужно догадаться скачать.
function useUndeliverableCount() {
	const [count, setCount] = useState(0);

	async function refresh() {
		const user = currentUser.value;
		const dbKey = dbKeySig.value;
		if (!user || !dbKey) return setCount(0);
		setCount(await db.table("undeliverable").where("ownerPubkey").equals(user.id).count());
	}

	useEffect(() => {
		refresh();
	}, [currentUser.value, dbKeySig.value]);

	return { count, refresh };
}

function useDeliverySnapshot() {
	const [busy, setBusy] = useState(false);

	async function download() {
		const user = currentUser.value;
		const dbKey = dbKeySig.value;
		if (!user || !dbKey) return;
		setBusy(true);
		try {
			const snapshot = await buildDeliverySnapshot(user.id, dbKey);
			await getPlatform().files.saveAs({
				name: `delivery-snapshot_${Date.now()}.json`,
				mime: "application/json",
				data: JSON.stringify(snapshot, null, 2),
			});
		} finally {
			setBusy(false);
		}
	}

	return { download, busy };
}

function useReleaseHashStatus() {
	return useAsyncCheck(async () => {
		if (import.meta.env.DEV) return muted("diagnostics.status.skippedDev");
		const resp = await fetch(location.href, { cache: "no-store" });
		const buf = await resp.arrayBuffer();
		const digest = await crypto.subtle.digest("SHA-256", buf);
		const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
		// SHA-256 — не перевод, показывается как есть.
		return { kind: "ok", raw: hex };
	});
}

function useNip06Status() {
	return useAsyncCheck(async () => {
		const VECTOR_MNEMONIC = "leader monkey parrot ring guide accident before fence cannon height naive bean";
		const VECTOR_PRIVKEY_HEX = "7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a";
		const VECTOR_PUBKEY_HEX = "17162c921dc4d2518f9a101db33695df1afb56ab82f5ff3e5da6eec3ca5cd917";
		const privKey = await mnemonicToPrivateKey(VECTOR_MNEMONIC);
		const privHex = bytesToHex(privKey);
		if (privHex !== VECTOR_PRIVKEY_HEX) {
			throw checkError("diagnostics.selfCheck.nip06Priv");
		}
		const pubKey = getPublicKey(privKey);
		const pubHex = bytesToHex(pubKey);
		if (pubHex !== VECTOR_PUBKEY_HEX) {
			throw checkError("diagnostics.selfCheck.nip06Pub");
		}
		return okDetailKey("diagnostics.selfCheck.okNip06");
	});
}

function useKeystoreStatus() {
	return useAsyncCheck(async () => {
		const fakePrivKey = new Uint8Array(32).fill(9);
		const ms1 = deriveMasterSecret(fakePrivKey);
		const ms2 = deriveMasterSecret(fakePrivKey);
		if (bytesToHex(ms1) !== bytesToHex(ms2)) {
			throw checkError("diagnostics.selfCheck.masterSecret");
		}
		const dbKeyDerived = deriveDbKey(ms1);
		if (dbKeyDerived.length !== 32) {
			throw checkError("diagnostics.selfCheck.dbKeyLength");
		}
		const tag1 = opaqueDTag(ms1, 30051, "a:b");
		const tag2 = opaqueDTag(ms1, 30051, "a:b");
		const tag3 = opaqueDTag(ms1, 30051, "a:c");
		if (tag1 !== tag2 || tag1 === tag3 || tag1.length !== 64) {
			throw checkError("diagnostics.selfCheck.opaqueDTag");
		}

		const testId = "diag-selfcheck-" + Date.now();
		await encryptAndStore(fakePrivKey, "diagnostics-self-check-password", testId);
		const decrypted = await decryptPrivateKey("diagnostics-self-check-password", testId);
		await db.table("keystore").delete(testId);
		if (bytesToHex(decrypted) !== bytesToHex(fakePrivKey)) {
			throw checkError("diagnostics.selfCheck.keystoreRoundtrip");
		}

		return okDetailKey("diagnostics.selfCheck.okKeys");
	});
}

function useSignCryptoStatus() {
	return useAsyncCheck(() => {
		const aliceSk = generateSecretKey();
		const bobSk = generateSecretKey();
		const bobPk = nostrGetPublicKey(bobSk);
		const alicePk = nostrGetPublicKey(aliceSk);

		const signed = sign({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: "diag" }, aliceSk);
		if (!verify(signed)) {
			throw checkError("diagnostics.selfCheck.signVerify");
		}
		const tampered = { ...signed, content: "tampered" };
		if (verify(tampered)) {
			throw checkError("diagnostics.selfCheck.verifyTamper");
		}

		const ct = nip44Encrypt("hello", aliceSk, bobPk);
		const pt = nip44Decrypt(ct, bobSk, alicePk);
		if (pt !== "hello") {
			throw checkError("diagnostics.selfCheck.nip44Roundtrip");
		}

		const wrapped = nip59Wrap({ kind: 14, content: "hi", tags: [] }, aliceSk, bobPk);
		if (wrapped.kind !== 1059) {
			throw checkError("diagnostics.selfCheck.nip59Kind");
		}
		const rumor = nip59Unwrap(wrapped, bobSk);
		if (rumor.content !== "hi" || rumor.pubkey !== alicePk) {
			throw checkError("diagnostics.selfCheck.nip59Unwrap");
		}

		return ok("sign/verify, nip44, nip59");
	});
}

function useCryptoWorkerStatus() {
	return useAsyncCheck(async () => {
		let worker;
		try {
			worker = new CryptoWorker();
			const api = Comlink.wrap(worker);
			const sk = generateSecretKey();
			const validEvent = sign({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: "worker-check" }, sk);
			const invalidEvent = { ...validEvent, content: "tampered" };
			const results = await api.batchVerify([validEvent, invalidEvent]);
			if (!(results[0] === true && results[1] === false)) {
				throw checkError("diagnostics.selfCheck.batchVerify", { results: JSON.stringify(results) });
			}

			const { encryptFile, decryptFile } = await import("../../core/crypto/file-crypto.js");
			const testFile = crypto.getRandomValues(new Uint8Array(1000));
			const { key, blob } = encryptFile(testFile);
			const decrypted = decryptFile(blob, key);
			const filesMatch = decrypted.length === testFile.length && decrypted.every((b, i) => b === testFile[i]);
			if (!filesMatch) {
				throw checkError("diagnostics.selfCheck.fileCrypto");
			}

			return okDetailKey("diagnostics.selfCheck.okWorker");
		} finally {
			worker?.terminate();
		}
	});
}

// НЕ секрет: фиксированная тестовая identity ТОЛЬКО для этого self-check
// (sha256("ugolok-diagnostics-self-check-v1")). Раньше ключ генерировался
// заново на каждый клик — pubkey непредсказуем, поэтому write-whitelist
// локального relay (deny-by-default, этап 17, AC-14) отклонял публикацию
// каждый раз (см. log.md, этап 20). Один и тот же публично известный pubkey
// можно один раз внести в server/strfry/whitelist.json — остальные identity
// по-прежнему отклоняются, свойство whitelist не ослаблено.
const DIAGNOSTICS_SELF_CHECK_PRIVKEY = hexToBytes(
	"87d0ba41e92f084a0b82cdfac5a35cb8b0dd6ae279254eb71542f55c649ed32b",
);

function waitForConnState(conn, predicate, timeoutMs) {
	return new Promise((resolve, reject) => {
		if (predicate(conn.getState())) return resolve();
		const t0 = Date.now();
		const iv = setInterval(() => {
			if (predicate(conn.getState())) {
				clearInterval(iv);
				resolve();
			} else if (Date.now() - t0 > timeoutMs) {
				clearInterval(iv);
				reject(checkError("diagnostics.selfCheck.connTimeout", { state: conn.getState() }));
			}
		}, 50);
	});
}

function useTransportSyncCheck() {
	const [status, setStatus] = useState(() => muted("diagnostics.status.notRun"));
	const alive = useRef(true);
	useEffect(() => () => {
		alive.current = false;
	}, []);

	async function run() {
		const relayUrl = selfCheckRelayUrl(getRelayMembers(), DEFAULT_RELAYS);
		const setStatusSafe = (v) => alive.current && setStatus(v);
		setStatusSafe(progress("diagnostics.status.connecting"));
		let conn;
		let worker;
		try {
			const privKey = DIAGNOSTICS_SELF_CHECK_PRIVKEY;
			const pubKeyHex = bytesToHex(getPublicKey(privKey));

			conn = createRelayConnection(relayUrl);
			conn.connect();
			await waitForConnState(conn, (s) => s === "connected", 8000);

			worker = new CryptoWorker();
			const api = Comlink.wrap(worker);
			const verifyBatch = (events) => api.batchVerify(events);

			setStatusSafe(progress("diagnostics.status.publishing"));
			const pub = createPublisher(conn);
			conn.addMessageHandler(pub.handleMessage);
			const profileEvent = buildProfileEvent(privKey, { name: "diag-self-check", about: "этап 20, самопроверка" });
			const relayListEvent = buildRelayListEvent(privKey, [{ url: relayUrl, read: true, write: true }]);
			const [profileResult, relayListResult] = await Promise.all([pub.publish(profileEvent), pub.publish(relayListEvent)]);
			if (!profileResult.ok || !relayListResult.ok) {
				throw checkError("diagnostics.selfCheck.relayRejected"); // см. server/strfry/whitelist.json
			}

			setStatusSafe(progress("diagnostics.status.bootstrap"));
			const bootResult = await runBootstrap(conn, pubKeyHex, { verifyBatch });
			if (bootResult.addedCount < 2) {
				throw checkError("diagnostics.selfCheck.bootstrapCount", { found: bootResult.addedCount });
			}

			setStatusSafe(progress("diagnostics.status.syncing"));
			let caughtUp = false;
			const sync = await startIncrementalSync(conn, pubKeyHex, {
				verifyBatch,
				onCaughtUp: () => {
					caughtUp = true;
				},
			});
			await new Promise((resolve) => setTimeout(resolve, 500));
			sync.stop();
			if (!caughtUp) {
				throw checkError("diagnostics.selfCheck.syncNotConfirmed");
			}

			setStatusSafe(okText("diagnostics.status.transportOk", { relay: relayUrl, added: bootResult.addedCount }));
		} catch (e) {
			setStatusSafe(fail(e));
		} finally {
			worker?.terminate();
			conn?.close();
		}
	}

	return { status, run };
}

// Этап 73.5 — М6 (детект расхождения): список переписок, у которых накопилось
// consecutiveDecryptFailures >= порога (chat.js, DESYNC_THRESHOLD) — устройство
// подряд, без единого успешного приёма, теряло kind:445 этой группы даже после
// повторных попыток буфера (73.4). "Пересоздать" — recreateChatConversation
// (chat.js): забывает локальное состояние, дальше отрабатывают уже
// существующие пути И3/И4 (коммиттер создаст заново / sibling-Welcome догонит).
function useDesyncedChats() {
	const [chats, setChats] = useState([]);
	const [busyContact, setBusyContact] = useState(null);

	async function refresh() {
		const user = currentUser.value;
		const dbKey = dbKeySig.value;
		if (!user || !dbKey) return setChats([]);
		setChats(await listDesyncedChats(user.id, dbKey));
	}

	useEffect(() => {
		refresh();
	}, [currentUser.value, dbKeySig.value]);

	async function recreate(contactPubkey) {
		const user = currentUser.value;
		const dbKey = dbKeySig.value;
		const privKey = privKeySig.value;
		if (!user || !dbKey || !privKey) return;
		setBusyContact(contactPubkey);
		try {
			// Этап 5 (MESSAGE-DELIVERY-TZ.md, З5.7) — раньше recreateChatConversation
			// только забывала локальное состояние; теперь она сама немедленно
			// пересоздаёт группу и шлёт собеседнику новый (generation-меченый)
			// Welcome — "починка провода", а не только локальная уборка.
			const publish = (event) => publishToContact(event, contactPubkey);
			await recreateChatConversation(user.id, privKey, contactPubkey, dbKey, publish, fetchDeviceKeyPackages, refreshGroupMessageSubscription);
			await refresh();
		} finally {
			setBusyContact(null);
		}
	}

	return { chats, recreate, busyContact };
}

// Панель раздела — та же молекула, что в settings.jsx/profile.jsx
// (MOLECULES.md). НЕ заводи здесь свою: если понадобится общая, вынести
// её в отдельный модуль — но это отдельная задача, не эта.
// flat — внутри строки настроек: панель без подложки (components/panel.css).
function Panel({ title, hint, icon: Icon, flat, children }) {
	return (
		<section class={flat ? "panel panel--flat" : "panel"}>
			<div class="panel__head">
				<h2 class="panel__title">
					{Icon && <Icon />}
					{title}
				</h2>
				{hint && <p class="panel__hint t-hint">{hint}</p>}
			</div>
			{children}
		</section>
	);
}

// Плитка показателя. tone=null — когда числа нет и красить нечего;
// зелёная точка у неизвестного значения врала бы. title — подпись плитки сверху;
// onOpen — плитка-кнопка (открывает журнал состояний с фильтром своей области).
function Metric({ title, value, label, tone, onOpen, openLabel }) {
	const body = (
		<>
			<span class="metric__title">{title}</span>
			<span class="metric__value bar" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
				{tone && <span class={`dot dot--${tone}`} aria-hidden="true" />}
				{value}
			</span>
			<span class="t-meta">{label}</span>
		</>
	);
	if (!onOpen) {
		return (
			<div class="metric stack" style={{ "--gap": "var(--space-3xs)" }}>
				{body}
			</div>
		);
	}
	return (
		<button type="button" class="metric metric--link stack" style={{ "--gap": "var(--space-3xs)" }} onClick={onOpen} title={openLabel}>
			{body}
			<span class="metric__more t-meta" aria-hidden="true">
				{t("diagnostics.metrics.openJournal")}
			</span>
		</button>
	);
}

// Худший тон из трёх сервисов: «не отвечает» — красный, «проверка…» — жёлтый.
function servicesTone(health) {
	const tones = SERVICE_KINDS.map((k) => stateTone("health", health[k].status));
	if (tones.includes("bad")) return "bad";
	if (tones.includes("muted") || tones.includes("warn")) return "warn";
	return "good";
}

function Gauge({ used, total }) {
	const pct = Math.min(100, Math.round((used / total) * 100));
	const tone = pct >= 90 ? " gauge--bad" : pct >= 75 ? " gauge--warn" : "";
	return (
		<div class={`gauge${tone}`} role="img" aria-label={t("diagnostics.gaugeAria", { pct })}>
			<div class="gauge__fill" style={{ inlineSize: `${pct}%` }} />
		</div>
	);
}

// Строка таблицы состояний: [точка + название] [статус, по правому краю] [действие]. Колонки
// общие для всех строк, поэтому длинные значения не «пляшут» и не сдвигают соседей.
// status — объект статуса (diagnostics-status.js) или массив таких: цвет по худшему, тексты через « · ».
function EngineRow({ label, status, action }) {
	const list = Array.isArray(status) ? status : [status];
	return (
		<tr>
			<td class="set-table__name">
				<span class="dot" style={{ backgroundColor: statusTone(worstStatus(...list)) }} aria-hidden="true" />
				<span>{label}</span>
			</td>
			<td class="set-table__value">{list.map((s) => (s.raw != null ? s.raw : statusText(s))).join(" · ")}</td>
			<td class="set-table__action">{action}</td>
		</tr>
	);
}

export default function Diagnostics() {
	const checks = envChecks();
	const missingApis = checks.filter((c) => c.critical && !c.ok);

	const relays = useRelayStatus();
	const endpointRoutes = useEndpointRoutes();
	const configMeta = useConfigMeta();
	const device = useDeviceStorage();
	const bootLog = useBootLog();
	const desynced = useDesyncedChats();

	const sw = useServiceWorker();
	const dbStatus = useDatabaseStatus();
	const cacheStatus = useCacheStatus();
	const coreLogicStatus = useCoreLogicStatus();
	const outboxStatus = useOutboxStatus();
	const releaseHashStatus = useReleaseHashStatus();
	const nip06Status = useNip06Status();
	const keystoreStatus = useKeystoreStatus();
	const signCryptoStatus = useSignCryptoStatus();
	const cryptoWorkerStatus = useCryptoWorkerStatus();
	const transportSync = useTransportSyncCheck();
	const trace = useCallTrace();
	const deliveryTrace = useDeliveryTrace();
	const deliverySnapshot = useDeliverySnapshot();
	const undeliverable = useUndeliverableCount();

	const onlineRelays = relays.members.filter((m) => isRelayUp(m.state));
	// Сводный статус надзирателя (вход, синхронизация, очередь): зелёное реле ещё не значит «на связи».
	const linkStatus = transportStatus.value;
	const [reportState, flashReport] = useFlash();
	// Вкладки: «Обзор» (как было) и «Журнал состояний» (вариант C). Проверки движка стартуют при
	// открытии экрана в любой вкладке — их хуки выше, не внутри вкладки.
	const [tab, setTab] = useState("overview");
	// Плитки «Связь» и «Сервисы» открывают журнал сразу с фильтром своей области.
	const [journalFilter, setJournalFilter] = useState("all");
	const openJournal = (filter) => {
		setJournalFilter(filter);
		setTab("journal");
	};
	const health = serviceHealth.value;
	const servicesOk = SERVICE_KINDS.filter((k) => health[k].status === "ok").length;
	const peerName = (pk) => personLabel(pk, profiles.value[pk]).text;
	const latencies = Object.values(relays.latency).filter((v) => v != null);
	const bestLatency = latencies.length ? Math.min(...latencies) : null;
	// Строка замера реле: число / «замеряю…» (ещё нет результата) / «нет ответа за N с».
	const noAnswerText = t("diagnostics.metrics.noAnswerWithin", { s: Math.round(RELAY_MEASURE_TIMEOUT_MS / 1000) });
	const relayLatencyText = (url) => {
		const v = relays.latency[url];
		if (v === undefined) return t("diagnostics.probing");
		return v === null ? noAnswerText : t("diagnostics.metrics.ms", { n: v });
	};

	// Проблема — это то, что человек может либо исправить, либо обязан
	// знать. Отсутствие критического API и разошедшаяся переписка сюда
	// попадают; "service worker ещё не активен" — нет, это состояние, а
	// не проблема, и живёт в проверках движка.
	const problemCount = missingApis.length + desynced.chats.length;

	// НАЙДЕНО ЖИВЬЁМ (владелец, Mac mini, Э3, 2026-09-27) — platform.info()
	// был notImplemented на tauri.js, throw в теле рендера ронял ВЕСЬ экран
	// (пустой белый экран, ошибка только в консоли). Сам info() уже
	// реализован на всех адаптерах (см. platform/*.js), но try/catch —
	// защита на будущее от ЛЮБОГО метода адаптера, а не повтор именно этой
	// ошибки: экран диагностики не должен становиться нерабочим целиком
	// из-за одного платформенного вызова.
	let platformInfo;
	try {
		platformInfo = getPlatform().info();
	} catch {
		platformInfo = { shell: "?", os: "?", appVersion: "?", buildHash: "?" };
	}

	// Строки про контакты собираем заранее (экран открыт / нажатие кнопки): clipboard.writeText
	// после await теряет «жест пользователя» в Safari.
	const contactLinesRef = useRef(["# контакты", "не собрано"]);
	function refreshContactLines() {
		const user = currentUser.value;
		if (!user) return;
		collectContactDiagnosticsLines(user.id, dbKeySig.value).then((lines) => {
			contactLinesRef.current = lines;
		});
	}
	useEffect(refreshContactLines, [currentUser.value, dbKeySig.value]);

	async function copyReport() {
		const contactLines = contactLinesRef.current;
		const report = [
			`build ${BUILD_HASH}`,
			`db ${db.verno}`,
			`platform ${platformInfo.shell}/${platformInfo.os} v${platformInfo.appVersion}`,
			navigator.userAgent,
			"",
			...relays.members.map((m) => `${m.url} — ${m.state} — ${relays.latency[m.url] ?? "—"} ms`),
			...endpointRoutes.routes.flatMap(routeReportLines),
			...configReportLines(configMeta.meta),
			"",
			// Автоматы транспорта (docs/fsm.md): состояния и последние переходы — для разбора «не входит / не шлёт».
			...transportMachineLines(getTransportMachines()),
			"",
			...bootLog.lines.map((l) => `${bootLineTime(l)} [${l.level}] ${bootLineText(l)}`),
			"",
			// Журнал состояний (вкладка «Журнал состояний»): все переходы всех автоматов.
			...journalReportLines(getStateJournal()),
			"",
			// Контакты: состояния отношений, kind 3/10000, журнал — разбор «заявка есть, а во Входящих пусто».
			...contactLines,
		].join("\n");
		// Раньше ни подтверждения, ни ошибки: нажал — и непонятно, скопировалось ли.
		try {
			if (!navigator.clipboard?.writeText) throw new Error("clipboard");
			await navigator.clipboard.writeText(report);
			flashReport("done");
		} catch {
			flashReport("failed");
		}
	}

	const copyButton = (
		<button type="button" class="btn btn--info" onPointerDown={refreshContactLines} onClick={copyReport} aria-live="polite">
			{reportState === "done" ? t("diagnostics.copyReportDone") : reportState === "failed" ? t("diagnostics.copyReportFailed") : t("diagnostics.copyReport")}
		</button>
	);

	return (
		<Screen
			title={t("diagnostics.title")}
			tabs={
				<div class="tabs" role="tablist" aria-label={t("diagnostics.tabsAria")}>
					{["overview", "journal"].map((id) => (
						<button
							key={id}
							type="button"
							class="tab"
							role="tab"
							aria-selected={tab === id}
							onClick={() => {
								setJournalFilter("all");
								setTab(id);
							}}
						>
							{t(`diagnostics.tabs.${id}`)}
						</button>
					))}
				</div>
			}
		>
			{tab === "journal" ? (
				<StateJournal peerName={peerName} initialFilter={journalFilter} footer={<div class="row">{copyButton}</div>} />
			) : (
				<div class="stack" style={{ "--gap": "var(--space-l)" }}>
					{/* Четыре плитки — весь ответ на вопрос "как дела" до первого
					    клика. Больше четырёх не добавлять: пятая превращает сводку
					    обратно в список, из которого этот экран и вытаскивали.
					    Вариант 3 (выбор пользователя 2026-10-21): 2×2 на телефоне,
					    4 в ряд на широком — по ширине контейнера, не окна; бесполезная
					    плитка «— занято на сервере файлов» заменена «Сервисами»
					    (relay/Blossom/TURN), её подсказка переехала в «Хранилище». */}
					<div class="metric-grid">
						<Metric
							title={t("diagnostics.metrics.titleLink")}
							tone={bestLatency == null ? "warn" : transportTone(linkStatus)}
							value={bestLatency != null ? t("diagnostics.metrics.ms", { n: bestLatency }) : relays.probing ? t("diagnostics.probing") : t("diagnostics.metrics.noAnswer")}
							label={t("diagnostics.metrics.relays", { online: onlineRelays.length, total: relays.members.length })}
							onOpen={() => openJournal("status")}
							openLabel={t("diagnostics.metrics.openJournalAria", { area: t("diagnostics.metrics.titleLink") })}
						/>
						<Metric
							title={t("diagnostics.metrics.titleServices")}
							tone={servicesTone(health)}
							value={t("diagnostics.metrics.servicesOk", { ok: servicesOk, total: SERVICE_KINDS.length })}
							label={
								<span class="metric__services row" style={{ "--gap": "var(--space-2xs)" }}>
									{SERVICE_KINDS.map((k) => (
										<span key={k} class="bar" style={{ "--gap": "var(--space-3xs)", "--align": "center" }} title={stateLabel("health", health[k].status)}>
											<span class={`dot dot--${stateTone("health", health[k].status)}`} aria-hidden="true" />
											{serviceName(k)}
										</span>
									))}
								</span>
							}
							onOpen={() => openJournal("health")}
							openLabel={t("diagnostics.metrics.openJournalAria", { area: t("diagnostics.metrics.titleServices") })}
						/>
						<Metric
							title={t("diagnostics.metrics.titleDevice")}
							tone={device.usage == null ? null : "good"}
							value={device.usage == null ? t("diagnostics.metrics.unknown") : formatBytes(device.usage)}
							label={device.quota == null ? t("diagnostics.metrics.deviceNoQuota") : t("diagnostics.metrics.deviceOf", { total: formatBytes(device.quota) })}
						/>
						<Metric
							title={t("diagnostics.metrics.titleProblems")}
							tone={problemCount > 0 ? "bad" : "good"}
							value={String(problemCount)}
							label={t("diagnostics.metrics.problems")}
						/>
					</div>

					<Panel title={t("diagnostics.connectionTitle")} hint={t("diagnostics.connectionHint")} icon={IconGlobe}>
						<p class="set-row__text set-row__text--inline" role="status">
							<span class={`dot dot--${transportTone(linkStatus)}`} aria-hidden="true" />
							<span>{t("diagnostics.connStatus", { status: transportLabel(linkStatus) })}</span>
						</p>
						{relays.members.length === 0 ? (
							<p class="panel__hint t-hint">{t("diagnostics.noRelays")}</p>
						) : (
							<table class="set-table">
								<tbody>
									{relays.members.map((m) => (
										<tr key={m.url}>
											<td class="set-table__name">
												<span class={`dot dot--${isRelayUp(m.state) ? "good" : "warn"}`} aria-hidden="true" />
												<span class="set-table__text" title={m.url}>
													{m.url}
												</span>
											</td>
											<td class="set-table__value">
												{relayLatencyText(m.url)}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						)}
						<RelayRoutes state={endpointRoutes} />
						<ConfigSource state={configMeta} />
						<div class="row" style={{ "--gap": "var(--space-s)" }}>
							<button type="button" class="btn btn--info rigid" disabled={relays.probing} onClick={relays.refresh}>
								{relays.probing ? t("diagnostics.probing") : t("diagnostics.probeAgain")}
							</button>
						</div>
					</Panel>

					<Panel title={t("diagnostics.storageTitle")} icon={IconServer} flat>
						<div class="set-list">
							<div class="stack" style={{ "--gap": "var(--space-2xs)" }}>
								<div class="set-row">
									<span class="set-row__text">{t("diagnostics.deviceStorage")}</span>
									<span class="gauge__legend t-meta rigid">
										{device.usage == null
											? t("diagnostics.metrics.unknown")
											: device.quota == null
												? formatBytes(device.usage)
												: t("diagnostics.metrics.ofTotal", { used: formatBytes(device.usage), total: formatBytes(device.quota) })}
									</span>
								</div>
								{device.usage != null && device.quota ? <Gauge used={device.usage} total={device.quota} /> : null}
							</div>

							{/* Лимит хранилища не показывается числом, пока сервер его не
							    сообщает. Подставить сюда сумму размеров из files_nodes
							    нельзя: это "загруженное с ЭТОГО устройства", а не
							    "занятое на сервере", и расхождение молча вводило бы в
							    заблуждение. См. §10 п.1. */}
							<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
								<div class="set-row">
									<span class="set-row__text">{t("diagnostics.serverStorage")}</span>
									<span class="gauge__legend t-meta rigid">{t("diagnostics.metrics.unknown")}</span>
								</div>
								<p class="panel__hint t-hint">{t("diagnostics.serverStorageUnavailable")}</p>
							</div>
						</div>
					</Panel>

					<Panel title={t("diagnostics.trace.title")} hint={t("diagnostics.trace.hint")} flat>
						<div class="set-row">
							<div class="set-row__text set-row__text--inline">
								<span class={`dot dot--${trace.enabled ? "bad" : "muted"}`} aria-hidden="true" />
								<span>{trace.enabled ? t("diagnostics.trace.recording") : t("diagnostics.trace.notRecording")}</span>
							</div>
							<button type="button" class="btn btn--info rigid" onClick={trace.toggle}>
								{trace.enabled ? t("diagnostics.trace.disable") : t("diagnostics.trace.enable")}
							</button>
						</div>
						<p class="panel__hint t-hint">
							{trace.stats.count > 0
								? `${t("diagnostics.trace.recordsCount", { count: trace.stats.count })} · ${t("diagnostics.trace.period", { from: trace.stats.fromT, to: trace.stats.toT })}`
								: t("diagnostics.trace.recordsEmpty")}
						</p>
						<p class="panel__hint t-hint">{t("diagnostics.trace.chainHint")}</p>
						<div class="row" style={{ "--gap": "var(--space-s)" }}>
							<button type="button" class="btn btn--info rigid" onClick={() => downloadCallChainFile()}>
								{t("diagnostics.trace.downloadChain")}
							</button>
							<button type="button" class="btn btn--info rigid" disabled={trace.stats.count === 0} onClick={trace.download}>
								{t("diagnostics.trace.download")}
							</button>
							<button type="button" class="btn btn--info rigid" disabled={trace.stats.count === 0} onClick={trace.copy}>
								{trace.copyState === "copied" ? t("diagnostics.trace.copied") : t("diagnostics.trace.copy")}
							</button>
							{trace.canShare && (
								<button type="button" class="btn btn--info rigid" disabled={trace.stats.count === 0} onClick={trace.share}>
									{t("diagnostics.trace.share")}
								</button>
							)}
							<button type="button" class="btn btn--info rigid" disabled={trace.stats.count === 0} onClick={trace.clear}>
								{t("diagnostics.trace.clear")}
							</button>
						</div>
					</Panel>

					{/* Этап 0 (PROCESS-DOCS/AUDIT/MESSAGE-DELIVERY-TZ.md, З0.1/З0.2) — журнал
					    доставки 1:1 сообщений и снимок состояния. Переведена, как весь экран:
					    раньше панель была только по-русски и в английском интерфейсе. */}
					<Panel flat title={t("diagnostics.delivery.title")} hint={t("diagnostics.delivery.hint")}>
						<div class="set-row">
							<div class="set-row__text set-row__text--inline">
								<span class={`dot dot--${deliveryTrace.enabled ? "bad" : "muted"}`} aria-hidden="true" />
								<span>{deliveryTrace.enabled ? t("diagnostics.trace.recording") : t("diagnostics.trace.notRecording")}</span>
							</div>
							<button type="button" class="btn btn--info rigid" onClick={deliveryTrace.toggle}>
								{deliveryTrace.enabled ? t("diagnostics.trace.disable") : t("diagnostics.trace.enable")}
							</button>
						</div>
						<p class="panel__hint t-hint">
							{deliveryTrace.stats.count > 0
								? `${t("diagnostics.trace.recordsCount", { count: deliveryTrace.stats.count })} · ${t("diagnostics.trace.period", { from: deliveryTrace.stats.fromT, to: deliveryTrace.stats.toT })}`
								: t("diagnostics.trace.recordsEmpty")}
						</p>
						<div class="row" style={{ "--gap": "var(--space-s)" }}>
							<button type="button" class="btn btn--info rigid" disabled={deliveryTrace.stats.count === 0} onClick={deliveryTrace.download}>
								{t("diagnostics.delivery.download")}
							</button>
							<button type="button" class="btn btn--info rigid" disabled={deliveryTrace.stats.count === 0} onClick={deliveryTrace.copy}>
								{deliveryTrace.copyState === "copied" ? t("diagnostics.trace.copied") : t("diagnostics.trace.copy")}
							</button>
							<button type="button" class="btn btn--info rigid" disabled={deliveryTrace.stats.count === 0} onClick={deliveryTrace.clear}>
								{t("diagnostics.trace.clear")}
							</button>
						</div>
						{undeliverable.count > 0 && (
							<p class="panel__hint t-hint" role="alert" style={{ color: "var(--bad)" }}>
								{tPlural("diagnostics.delivery.undeliverable", undeliverable.count, { count: undeliverable.count })}
							</p>
						)}
						<div class="row" style={{ "--gap": "var(--space-s)" }}>
							<button type="button" class="btn btn--info rigid" disabled={deliverySnapshot.busy} onClick={deliverySnapshot.download}>
								{t("diagnostics.delivery.snapshot")}
							</button>
						</div>
					</Panel>

					<Panel title={problemCount > 0 ? t("diagnostics.problemsTitleN", { count: problemCount }) : t("diagnostics.problemsTitle")} icon={IconShield}>
						{problemCount === 0 && <p class="panel__hint t-hint">{t("diagnostics.noProblems")}</p>}

						{missingApis.map((c) => (
							<p key={c.label} class="callout callout--bad">
								{t("diagnostics.missingApi", { name: c.label })}
							</p>
						))}

						{desynced.chats.map((c) => (
							<div key={c.contactPubkey} class="callout callout--bad row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
								<span class="grow">
									{t("diagnostics.desyncedChat", {
										name: personLabel(c.contactPubkey, profiles.value[c.contactPubkey]).text,
										count: c.consecutiveDecryptFailures,
									})}
								</span>
								<button
									type="button"
									class="btn btn--info rigid"
									disabled={desynced.busyContact === c.contactPubkey}
									onClick={() => desynced.recreate(c.contactPubkey)}
								>
									{desynced.busyContact === c.contactPubkey ? t("diagnostics.recreating") : t("diagnostics.recreate")}
								</button>
							</div>
						))}
					</Panel>

					<div class="stack" style={{ "--gap": "var(--space-s)" }}>
						<details class="disclosure">
							<summary>
								<IconChevronDown />
								{t("diagnostics.bootLogSummary", { count: bootLog.lines.length, problems: bootLog.problems })}
							</summary>
							<div class="disclosure__body">
								<div class="logview scroller stack">
									{bootLog.lines.map((line, i) => (
										<div key={i} class={`logview__line${line.level === "info" ? "" : ` logview__line--${line.level === "warn" ? "warn" : "bad"}`}`}>
											<span class="logview__t">{bootLineTime(line)}</span>
											<span>{bootLineText(line)}</span>
										</div>
									))}
								</div>
							</div>
						</details>

						<details class="disclosure">
							<summary>
								<IconChevronDown />
								{t("diagnostics.engineSummary")}
							</summary>
							<div class="disclosure__body">
								<table class="set-table">
									<tbody>
										<EngineRow label={t("diagnostics.engine.crypto")} status={signCryptoStatus} />
										<EngineRow label={t("diagnostics.engine.keys")} status={[nip06Status, keystoreStatus]} />
										<EngineRow label={t("diagnostics.engine.worker")} status={cryptoWorkerStatus} />
										<EngineRow label={t("diagnostics.engine.crdt")} status={coreLogicStatus} />
										<EngineRow label={t("diagnostics.engine.database")} status={dbStatus} />
										<EngineRow label={t("diagnostics.engine.outbox")} status={outboxStatus} />
										<EngineRow label={t("diagnostics.engine.serviceWorker")} status={[sw, cacheStatus]} />
										<EngineRow label={t("diagnostics.engine.release")} status={releaseHashStatus} />
										<EngineRow
											label={t("diagnostics.engine.transport")}
											status={transportSync.status}
											action={
												<button type="button" class="btn btn--info rigid" onClick={transportSync.run}>
													{t("diagnostics.check")}
												</button>
											}
										/>
									</tbody>
								</table>
							</div>
						</details>

						<details class="disclosure">
							<summary>
								<IconChevronDown />
								{t("diagnostics.advancedSummary")}
							</summary>
							<div class="disclosure__body">
								<ConnectionEndpoints />
							</div>
						</details>
					</div>

					<p class="buildinfo">
						{t("diagnostics.buildLine", { hash: BUILD_HASH, schema: db.verno })} · {platformInfo.shell}/{platformInfo.os} v{platformInfo.appVersion} · {navigator.userAgent}{" "}
						{copyButton}
					</p>
				</div>
			)}
		</Screen>
	);
}
