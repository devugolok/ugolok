// Мост к исходящей очереди (transport-decomposition.md, шаг 12; «артерии» и DMA): издатель
// текущего сеанса, publish/publishToContact, доставка на relay получателя, проталкивание outbox
// при подключении и по таймеру. Нижний слой: отделы routes/* и сценарий входа сюда не нужны.
// Издателя создаёт и снимает сеанс (setPublisher), здесь он только хранится и используется.
import { publishToRelay } from "../../../core/transport/relay-pool.js";
import { CALL_SIGNAL_KIND } from "../../../domain/calls/signaling-adapter.js";
import { SESSION_PRESENCE_KIND } from "../../../domain/messaging/session-presence.js";
import { pairedRelayUrl } from "../paired-relay.js";
import { getRuntimeConfig } from "../../../domain/settings/runtime-config.js";
import { selectInboxRelays } from "../../../domain/identity/dm-relay-list.js";
import { db } from "../../../core/store/database.js";
import { drain } from "../../../core/store/outbox.js";
import { transitionMessage } from "../../../domain/messaging/machine.js";
import { record as traceDelivery } from "../../../core/diag/delivery-trace.js";
import { bumpMessagingActivity } from "../chats.js";
import { fetchInboxRelays } from "./queries.js";
import { noConnectionError, setNetPublish } from "../net-publish.js";

let publisher = null;
let ownRelayUrls = []; // relay из настроек пользователя — единственные, куда клиент ходит сам (AUDIT-EGOROD)
let outboxDrainTimer = null; // Этап 3 (З3.2) — периодический drain, не только на "connected"

export function setPublisher(next) {
	publisher = next;
}

export function getPublisher() {
	return publisher;
}

export function setOwnRelayUrls(urls) {
	ownRelayUrls = urls;
}

// AC-09 — auto-drain: вызывается и при первом подключении (явно, после создания
// publisher — на этот момент onStateChange уже мог отстреляться с publisher===null),
// и при каждом авто-reconnect relay-pool.js после обрыва связи (через onStateChange).
// Fire-and-forget — не должен блокировать остальной connect()/reconnect-flow; сбой
// (relay снова недоступен посреди попытки) проглатывается, не валит вызывающий код.
export async function drainOutboxSafely(publish, dbKey) {
	traceDelivery("drain.start", { source: "outbox" });
	try {
		const { sentCount, finallyFailedEventIds } = await drain(async (record) => {
			const result = await publish(record.event);
			if (result.ok) {
				await db.table("messages").where("id").equals(record.eventId).modify({ status: "sent" });
			}
			return result;
		}, dbKey);
		// Этап 3 (MESSAGE-DELIVERY-TZ.md, З3.2) — messages.status становится
		// "failed" ТОЛЬКО когда outbox исчерпал MAX_ATTEMPTS для этой записи
		// (drain() выше решает это, не каждый отдельный неудачный проход) —
		// раньше ОДНА неудача сразу хоронила статус, теперь "sending" держится,
		// пока есть шанс на повтор (AUDIT-BRIEFING §4.6).
		for (const eventId of finallyFailedEventIds) {
			await db
				.table("messages")
				.where("id")
				.equals(eventId)
				.modify((row) => {
					// Защитный guard — строка могла уйти в "sent" по другому пути
					// (например, зеркало 446 её уже подтвердило) между провалом outbox
					// и этим проходом, или уже быть удалённой пользователем ("удалить
					// у себя") — .modify() тогда просто не находит строку. transitionMessage
					// бросает на недопустимом переходе (machine.js) — не выполнять его
					// вслепую здесь означало бы уронить весь цикл finallyFailedEventIds.
					if (row.status === "sending") row.status = transitionMessage(row.status, "FAIL");
				});
		}
		traceDelivery("drain.done", { source: "outbox", sentCount, finalFailures: finallyFailedEventIds.length });
		if (sentCount > 0 || finallyFailedEventIds.length > 0) bumpMessagingActivity();
	} catch (e) {
		traceDelivery("drain.done", { source: "outbox", error: String(e?.message ?? e) });
		console.warn("drainOutboxSafely: не удалось опустошить outbox", e);
	}
}

// Этап 3 (MESSAGE-DELIVERY-TZ.md, З3.2) — "drain вызывается не только на
// connected, но и по таймеру": сообщение, чей backoff (outbox.js) созрел
// между реконнектами, иначе ждало бы следующего обрыва/восстановления связи
// произвольно долго, даже если соединение всё это время было живо (drain на
// "connected" срабатывает только на ПЕРЕХОД состояния, не повторно, пока
// соединение остаётся стабильным).
export const OUTBOX_DRAIN_INTERVAL_MS = 30000;

// onTick — просьба протолкнуть очередь (автомат outbox, supervisor.js): без связи он ждёт её,
// а не тратит попытки отправки.
export function startOutboxDrainTimer(onTick) {
	if (outboxDrainTimer) clearInterval(outboxDrainTimer);
	outboxDrainTimer = setInterval(onTick, OUTBOX_DRAIN_INTERVAL_MS);
	if (typeof outboxDrainTimer?.unref === "function") outboxDrainTimer.unref();
}

export function stopOutboxDrainTimer() {
	if (outboxDrainTimer) {
		clearInterval(outboxDrainTimer);
		outboxDrainTimer = null;
	}
}

// Этап 60 — фактическая доставка НА RELAY ПОЛУЧАТЕЛЯ: получатель мог не
// объявить kind:10050 вовсе, или сеть недоступна — best-effort целиком, не
// должно мешать основному publish() на СВОИ relay (см. publish()/
// publishToContact() ниже — вызывается fire-and-forget, не await).
// Не фильтрует relay, уже входящие в собственный список отправителя (см.
// CONTRACTS.md, этап 60 — сознательно, изредка избыточный повторный publish,
// relay дедуплицирует по id).
async function deliverToInboxRelays(recipientPubkeyHex, event) {
	// AUDIT-EGOROD: по умолчанию чужие relay не трогаем (см. selectInboxRelays) — не
	// делаем даже сетевой запрос за списком получателя, если использовать его нельзя.
	if (getRuntimeConfig().allowForeignInboxRelays !== true) return;
	try {
		const relays = selectInboxRelays(await fetchInboxRelays(recipientPubkeyHex), {
			ownRelayUrls,
			allowForeign: true,
		});
		await Promise.allSettled(relays.map((url) => publishToRelay(url, event)));
	} catch {
		// получатель не объявил inbox-relay / сеть недоступна — не критично
	}
}

// Правка контракта (этап 60) — сверх публикации на СВОИ relay (поведение не
// изменилось, тот же publisher.publish) теперь дополнительно best-effort
// доставляет на relay получателя, если у события есть тег #p (ЛЮБОЙ такой
// тег — не только gift wrap: kind:1059 несёт #p по протоколу NIP-59 всегда,
// kind:30053 channel VIEW-грант — тоже, см. CONTRACTS.md, этап 60). Не await —
// не должно задерживать/влиять на возврат publish() (AC-09 outbox-путь
// chat.js полагается на его текущий тайминг).
// Звонок и присутствие при сопряжении ждут OK именно острова. OK официального
// релея иначе выглядел бы как доставка, хотя подписка собеседника — на острове.
function requiredWriteUrlFor(event) {
	const url = pairedRelayUrl.value;
	if (!url) return undefined;
	if (event?.kind === CALL_SIGNAL_KIND || event?.kind === SESSION_PRESENCE_KIND) return url;
	return undefined;
}

export async function publish(event) {
	if (!publisher) {
		throw noConnectionError();
	}
	const requiredWriteUrl = requiredWriteUrlFor(event);
	const result = await publisher.publish(event, requiredWriteUrl ? { requiredWriteUrl } : undefined);
	const recipientTag = event.tags?.find((t) => t[0] === "p");
	if (recipientTag) deliverToInboxRelays(recipientTag[1], event);
	return result;
}

// Этап 60 — для kind:445 (MLS group message), у которого НЕТ тега #p
// (адресация по #h группы, эфемерный отправитель — сознательное решение
// этапа 24). Вызывает publisher.publish НАПРЯМУЮ, не через publish() выше —
// иначе Welcome (несёт #p САМ, kind:1059) получил бы двойную доставку.
export async function publishToContact(event, contactPubkeyHex) {
	if (!publisher) {
		throw noConnectionError();
	}
	traceDelivery("publish.sent", { eventId: event.id, kind: event.kind });
	const result = await publisher.publish(event);
	deliverToInboxRelays(contactPubkeyHex, event);
	return result;
}

setNetPublish(publish);
