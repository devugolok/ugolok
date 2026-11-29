// Одноразовые запросы REQ+EOSE (профили, журнал загрузок, inbox-relay, ключи устройств).
// Вынесено из transport.js без изменений логики (transport-decomposition.md, шаг 1): соединение
// и проверку подписей берут у сеанса через bindQuerySession (геттеры — значения меняются при входе).
import { pickLatest } from "../../../core/sync/lww.js";
import { oneShotRequest } from "../../../core/transport/deadline.js";
import { accumulateProfileVersions } from "../../../domain/identity/profile.js";
import { parseDmRelayListEvent } from "../../../domain/identity/dm-relay-list.js";
import { keyPackageCredentialPubkey } from "../../../core/crypto/mls-session.js";

let session = { connection: () => null, verifyBatch: () => null };

export function bindQuerySession(next) {
	session = next;
}

export function clearInboxRelayCache() {
	inboxRelayCache.clear();
}

export function decodeBase64(str) {
	return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}

// Этап 60 — кэш обнаруженных inbox-relay (kind:10050) получателей: без него
// КАЖДОЕ сообщение в чате делало бы новый REQ+EOSE round-трип перед попыткой
// доставки. TTL, не "навсегда" — получатель может сменить relay-список в
// любой момент сессии, а наша копия не узнает об этом сама по себе.
const INBOX_RELAY_CACHE_TTL_MS = 5 * 60 * 1000;
const inboxRelayCache = new Map(); // pubkeyHex -> { relays: string[], fetchedAt: number }

// Этап 60 — one-shot REQ+EOSE по kind:10050 (NIP-17) конкретного pubkey, тот
// же паттерн, что fetchProfiles. pickLatest (не merge нескольких копий) —
// replaceable событие, при запросе через собственный пул (несколько СВОИХ
// read-relay, этап 58) разные relay пула МОГУТ вернуть разные по свежести
// версии одного и того же kind:10050 автора; берём ровно одну, самую свежую.
// Кэш (INBOX_RELAY_CACHE_TTL_MS) — иначе каждое сообщение делало бы новый
// round-трип перед попыткой доставки.
export async function fetchInboxRelays(pubkeyHex) {
	const connection = session.connection();
	const verifyBatchFn = session.verifyBatch();
	const cached = inboxRelayCache.get(pubkeyHex);
	if (cached && Date.now() - cached.fetchedAt < INBOX_RELAY_CACHE_TTL_MS) return cached.relays;
	if (!connection) {
		throw new Error("нет активного соединения — вызовите ensureConnected() перед fetchInboxRelays()");
	}
	// Этап 2 (MESSAGE-DELIVERY-TZ.md, З2.3) — oneShotRequest даёт срок (10с) и
	// гарантированную очистку (removeMessageHandler+CLOSE) на любом исходе —
	// раньше EOSE, которое не пришло (AUTH-щель, обрыв без резолва подписки),
	// вешало fetchInboxRelays бесконечно, тот же класс дефекта, что H3.
	const collected = await oneShotRequest(connection, [{ authors: [pubkeyHex], kinds: [10050] }], { timeoutMs: 10000, verifyBatch: verifyBatchFn });

	const relays = collected.length > 0 ? parseDmRelayListEvent(pickLatest(collected)) : [];
	inboxRelayCache.set(pubkeyHex, { relays, fetchedAt: Date.now() });
	return relays;
}

// F-CT-04 (запрос профиля при добавлении контакта) — сознательно отложено в этапе 22
// на "UI/orchestration слой, этап 23" (см. CONTRACTS.md). Одноразовый REQ+EOSE (не
// постоянная подписка) по kind 0 для набора pubkey; kind 0 replaceable — relay сам
// отдаёт только последнюю версию на каждого автора, клиентский pickLatest не нужен.
// Этап 2 (MESSAGE-DELIVERY-TZ.md, З2.3/З2.4) — oneShotRequest: срок (10с) +
// гарантированная очистка обработчика на любом исходе (было известное
// ограничение — обработчик оставался в цепочке навсегда, см. git-историю).
// ТЗ-03 — журнал загрузок: одноразовый запрос пачек по требованию (экран хранилища).
// Автор пачек — производный ключ (не основной), поэтому в стартовую синхронизацию
// ({authors:[я]}) они не попадают. filter целиком задаёт domain/uploads/journal.js.
export async function fetchJournalEvents(filter) {
	const connection = session.connection();
	const verifyBatchFn = session.verifyBatch();
	if (!connection) {
		throw new Error("нет активного соединения — вызовите ensureConnected() перед fetchJournalEvents()");
	}
	return oneShotRequest(connection, [filter], { timeoutMs: 15000, verifyBatch: verifyBatchFn });
}

export async function fetchProfiles(pubkeys) {
	const connection = session.connection();
	const verifyBatchFn = session.verifyBatch();
	if (pubkeys.length === 0) return new Map();
	if (!connection) {
		// throw, не пустой Map — вызывающий код (ensureProfilesFetched) не должен
		// закэшировать "профиль не найден" только потому, что соединения ещё нет
		throw new Error("нет активного соединения — вызовите ensureConnected() перед fetchProfiles()");
	}
	const results = new Map();
	const events = await oneShotRequest(connection, [{ authors: pubkeys, kinds: [0] }], { timeoutMs: 10000, verifyBatch: verifyBatchFn });
	// Этап 74 — Часть B, T5.1 (P-1): несколько версий ОДНОГО pubkey в ОДНОМ
	// REQ+EOSE (multi-relay pool) — LWW-гейт (не последняя ПРИБЫВШАЯ, а
	// последняя СОЗДАННАЯ), см. CONTRACTS.md/DESIGN.md "Этап 74".
	for (const event of events) {
		accumulateProfileVersions(results, event);
	}

	return results;
}

// Аналог fetchProfiles, но kind 443 (KeyPackage) — одноразовый REQ, throw если
// не найдено НИ ОДНОГО устройства (chat.js's ensureChatEstablished превращает
// это в понятную ошибку "у контакта нет опубликованного ключа для сообщений").
//
// Этап 72 — было: fetchKeyPackage брало "какое попадётся последним" среди
// НЕСКОЛЬКИХ kind:443 от разных устройств контакта (kind 443 не replaceable —
// у контакта с 2+ устройствами их несколько на relay одновременно, это штатно,
// см. DESIGN.md "Этап 25" §1). Недетерминированный выбор приводил к split-brain
// (DESIGN.md "Этап 72"): разные инициаторы чата могли добавить РАЗНОЕ
// устройство контакта в MLS-группу под одним и тем же #h-тегом. Теперь
// возвращаются ВСЕ известные устройства (дедуп по тегу device, при повторной
// публикации одним и тем же устройством побеждает более свежий created_at) —
// вызывающий код (ensureChatEstablished) добавляет их ОДНИМ commit'ом.
// Этап 2 (MESSAGE-DELIVERY-TZ.md, З2.3) — H3 (MESSAGE-DELIVERY-AUDIT-
// BRIEFING.md, tests/harness/h3-keypackage-hang-repro.mjs): этот REQ доказанно
// висел бесконечно без EOSE (AUTH-щель/потерянный кадр) — ensureChatEstablished
// (и вся sendChatMessageAction) не завершалась НИКОГДА, кнопка "Отправить"
// оставалась busy без обратной связи. oneShotRequest даёt срок (10с, явно —
// то же значение, что дефолт, но названо буквально по ТЗ) — по истечении
// DomainError("errors.keyPackageTimeout") всплывает в UI как понятная ошибка
// (errorMessage() в ui/signals/i18n.js), а не зависшая форма.
export async function fetchDeviceKeyPackages(pubkeyHex) {
	const connection = session.connection();
	const verifyBatchFn = session.verifyBatch();
	if (!connection) {
		throw new Error("нет активного соединения — вызовите ensureConnected() перед fetchDeviceKeyPackages()");
	}
	const devices = new Map(); // deviceId -> {wireBytes, createdAt}
	const events = await oneShotRequest(connection, [{ authors: [pubkeyHex], kinds: [443] }], {
		timeoutMs: 10000,
		verifyBatch: verifyBatchFn,
		key: "errors.keyPackageTimeout",
	});
	for (const event of events) {
		try {
			const deviceTag = event.tags.find((t) => t[0] === "device");
			if (!deviceTag) continue; // легаси/чужеродное — не наш протокол, пропустить
			const deviceId = deviceTag[1];
			const wireBytes = decodeBase64(event.content);
			// NIP-59 тут ни при чём: событие уже от authors и с верной подписью.
			// Credential внутри пакета всё равно обязан называть того же pubkey.
			if (keyPackageCredentialPubkey(wireBytes) !== event.pubkey) continue;
			const existing = devices.get(deviceId);
			if (existing && existing.createdAt >= event.created_at) continue; // не свежее — не перезаписывать
			devices.set(deviceId, { wireBytes, createdAt: event.created_at });
		} catch {
			// повреждённый content — пропустить, не ронять весь fetch (тот же принцип, что fetchProfiles)
		}
	}

	if (devices.size === 0) {
		throw new Error("у контакта нет опубликованного ключа для сообщений");
	}
	return devices;
}

// DESIGN.md, этап 25, раздел 1 — one-shot REQ по ВСЕМ kind 443, когда-либо
// опубликованным этой identity (включая собственные устройства) — вход для
// syncDeviceMembership (devices.js). Пустой массив — нормальный случай (аккаунт без
// второго устройства), НЕ throw (в отличие от fetchKeyPackage — отсутствие анонсов
// не ошибка, это просто "устройство пока одно").
export async function fetchOwnKeyPackageAnnounces(ownerPubkey) {
	const connection = session.connection();
	const verifyBatchFn = session.verifyBatch();
	if (!connection) {
		throw new Error("нет активного соединения — вызовите ensureConnected() перед fetchOwnKeyPackageAnnounces()");
	}
	const announces = [];
	// Этап 2 (MESSAGE-DELIVERY-TZ.md, З2.3) — oneShotRequest: срок (10с) +
	// гарантированная очистка обработчика на любом исходе.
	const events = await oneShotRequest(connection, [{ authors: [ownerPubkey], kinds: [443] }], { timeoutMs: 10000, verifyBatch: verifyBatchFn });
	for (const event of events) {
		try {
			const deviceTag = event.tags.find((t) => t[0] === "device");
			const wireBytes = decodeBase64(event.content);
			// Та же сверка, что в fetchDeviceKeyPackages: подпись события
			// не доказывает credential внутри. Потребитель проверяет ещё раз.
			if (keyPackageCredentialPubkey(wireBytes) !== event.pubkey) continue;
			announces.push({
				wireBytes,
				deviceId: deviceTag ? deviceTag[1] : undefined,
				eventPubkey: event.pubkey,
				createdAt: event.created_at,
				tags: event.tags,
			});
		} catch {
			// повреждённый content — пропустить, не ронять весь fetch
		}
	}

	return announces;
}
