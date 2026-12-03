// Отдел «профили и контакты»: живые профили (kind 0), свой список контактов и mute-лист,
// списки контактов собеседников с исходящей заявкой. Вынесено из transport.js без изменений
// (transport-decomposition.md, шаги 4–10); соединение, проверка подписей и слоты — через ctx.
import { ctx } from "../ctx.js";
import { processedEventIds, isNewEvent } from "../event-gate.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { accumulateProfileVersions, applyLiveOwnProfileEvent } from "../../../../domain/identity/profile.js";
import { bumpMessagingActivity } from "../../chats.js";
import { contacts, outgoingRequests, applyProfileUpdates, applyContactListEvent, applyMuteListEvent, applyPeerContactListEvent, applyContactDecisionsEvent, listWatchedProfiles } from "../../contacts.js";
import { CONTACT_DECISIONS_KIND, CONTACT_DECISIONS_D } from "../../../../domain/contacts/decisions.js";
import { bumpProfileActivity } from "../../profile.js";
import { releaseEventCursor, unclaimEvent } from "../../event-claim.js";

// Найденный баг (пользователь, этап 27-довесок-7): fetchProfiles/refreshProfiles — ОДНОРАЗОВЫЙ
// REQ+EOSE, обновление профиля контакта долетало только при СЛЕДУЮЩЕМ вызове refreshProfiles
// (т.е. при перемонтировании экрана — уйти и вернуться) — на уже открытом экране изменение
// собеседника не появлялось само. Аналог refreshGroupMessageSubscription, но для kind 0:
// ПОСТОЯННАЯ подписка — relay сначала отдаёт текущее состояние (REQ backlog), затем стримит
// НОВЫЕ kind-0 по мере публикации контактами, без переоткрытия экрана.
// НАЙДЕНО ПРИ РЕАЛИЗАЦИИ T6.2 (не домысел, не часть исходного ТЗ): contactPubkeys
// читался из legacy-таблицы `contacts` (db.version(1)) — она ОПУСТОШЕНА
// миграцией `migrateLegacyContactTables` (contact-runtime.js, этап 49) сразу
// после однократного переноса в `contactRelationships` и НИЧЕМ больше не
// заполняется. Для любой identity, подключавшейся хоть раз после этапа 49,
// `contactPubkeys` был ВСЕГДА пуст → функция всегда попадала в ранний
// `return` и НИКОГДА не создавала подписку — живые обновления профилей
// контактов были мертвы с этапа 49, отдельно от P-1/P-4. Источник истины —
// сигнал `contacts` (ui/signals/contacts.js), синхронизированный
// `configureContactRuntime`/`recomputeContactSignals` из `contactRelationships`.
//
// Этап 74 — Часть B, T6.2 (P-4, CONTRACTS.md/DESIGN.md "Этап 74"): authors
// расширен до [ownerPubkey, ...contacts.value] — живая подписка на СВОЙ
// kind:0. Ранний `return` при нуле контактов УДАЛЁН: новый пользователь без
// контактов всё равно обязан получать живые обновления СВОЕГО профиля.
export async function refreshLiveProfileSubscription(ownerPubkey) {
	if (!ctx.connection) return;

	if (!ctx.subs.profile) {
		ctx.subs.profile = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: async (events) => {
				const contactUpdates = new Map();
				let ownProfileChanged = false;
				for (const event of events) {
					if (!isNewEvent(event.id)) continue; // redelivery при resubscribe
					if (event.pubkey === ownerPubkey) {
						// T6.2 — LWW-корректность через hydrateOwnProfile/pickLatest (T7),
						// не повторное сравнение здесь.
						if (await applyLiveOwnProfileEvent(ownerPubkey, event)) ownProfileChanged = true;
						continue;
					}
					accumulateProfileVersions(contactUpdates, event);
				}
				let changed = ownProfileChanged;
				if (contactUpdates.size > 0) {
					const contactChanged = await applyProfileUpdates(contactUpdates);
					changed = changed || contactChanged;
				}
				if (ownProfileChanged) bumpProfileActivity();
				if (changed) {
					bumpMessagingActivity(); // этап 27, находка 2 — открытые экраны перечитывают profiles
				}
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.profile.handleMessage);
	}
	// CHANNEL-V2 часть A3 — authors расширен listWatchedProfiles(): раньше живая
	// подписка знала только про контакты, обновлённый kind:0 автора канала
	// (не контакта) не приезжал никогда, только на следующий явный запрос.
	// Повторный вызов (новый контакт добавлен/новый автор попал в watch) — тот
	// же приём, что subs.groupMessage: переподписка тем же subId идемпотентна
	// и дёшево обновляет набор authors.
	ctx.subs.profile.subscribe("live-profiles", [{ authors: [...new Set([ownerPubkey, ...contacts.value, ...listWatchedProfiles()])], kinds: [0] }]);
}

// Этап 74 — найдено живой проверкой (не домысел, не часть исходного ТЗ):
// PUBLISH_REQUEST/PUBLISH_ACCEPT/PUBLISH_REJECT/PUBLISH_CANCEL (contact-runtime.js)
// адресуют gift-wrap ТОЛЬКО собеседнику — сиблинг-устройство владельца узнавало
// о собственной отправленной/принятой заявке только на следующем connect()
// (reconcileContactsFromEventLog — bootstrap-скан, не живой). kind:3/kind:10000 —
// ОБЫЧНЫЕ (не gift-wrapped) события, подписанные самим владельцем — постоянная
// подписка на них, тот же принцип, что refreshLiveProfileSubscription (kind:0).
// Полный live-sync промежуточных PENDING-состояний — отдельная, более крупная
// задача (нужен self-addressed rumor с тегом реального peer'а, см. DESIGN.md);
// здесь — только финальные состояния (CONTACT/BLOCKED), они и были жалобой
// живой проверки.
export async function refreshLiveContactListSubscription(ownerPubkey) {
	if (!ctx.connection) return;
	if (!ctx.subs.contactList) {
		ctx.subs.contactList = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: async (events) => {
				let changed = false;
				for (const event of events) {
					if (!isNewEvent(event.id)) continue;
					try {
						if (event.kind === 3) {
							await applyContactListEvent(event);
							changed = true;
						} else if (event.kind === 10000) {
							await applyMuteListEvent(event);
							changed = true;
						} else if (event.kind === CONTACT_DECISIONS_KIND) {
							// Документ решений с другого устройства (отказ/удаление/блок/снятие).
							await applyContactDecisionsEvent(event);
							changed = true;
						}
						releaseEventCursor(ctx.connection, "live-contact-list", event.id);
					} catch {
						// повреждённый/чужеродный content — пропустить, не ронять батч.
						// id не остаётся «обработанным»: следующий кадр может примениться.
						unclaimEvent(processedEventIds, ctx.connection, "live-contact-list", event);
					}
				}
				// applyContactListEvent/applyMuteListEvent уже дёргают onStateChange->
				// recomputeContactSignals (contacts.value/blockedContacts.value — сигналы,
				// реактивны сами по себе) — bump нужен только для экранов, слушающих
				// messagingActivity по общему соглашению этого файла (тот же принцип, что
				// остальные подписчики выше).
				if (changed) bumpMessagingActivity();
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.contactList.handleMessage);
	}
	ctx.subs.contactList.subscribe("live-contact-list", [
		{ authors: [ownerPubkey], kinds: [3, 10000] },
		{ authors: [ownerPubkey], kinds: [CONTACT_DECISIONS_KIND], "#d": [CONTACT_DECISIONS_D] },
	]);
}

let outgoingPeerListKey = "";

// Сброс сеанса (teardown): следующий вход подписывается на списки собеседников заново.
export function resetOutgoingPeerListKey() {
	outgoingPeerListKey = "";
}

// Пока заявка исходящая, слушаем kind 3 адресата. Согласие 3004 — gift wrap
// без since: пропуск на обрыве сокета больше не повторяется. Список, изданный
// не раньше sentAt и содержащий меня, для автомата то же самое, что 3004.
// Пустой authors не шлём: на strfry это была бы подписка вообще на все kind 3.
export function refreshOutgoingPeerListSubscription(ownerPubkey, peers = outgoingRequests.value.map((state) => state.peerPubkey)) {
	if (!ctx.connection) return;
	const next = [...new Set(peers)].filter((pk) => typeof pk === "string" && pk && pk !== ownerPubkey).sort();
	const key = next.join(",");
	if (!key && !ctx.subs.outgoingPeerList) {
		outgoingPeerListKey = "";
		return;
	}
	if (key === outgoingPeerListKey && ctx.subs.outgoingPeerList) return;
	if (!ctx.subs.outgoingPeerList) {
		ctx.subs.outgoingPeerList = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: async (events) => {
				let changed = false;
				for (const event of events) {
					if (event?.kind !== 3 || event.pubkey === ownerPubkey) continue;
					if (processedEventIds.has(event.id)) continue;
					try {
						if (await applyPeerContactListEvent(event)) changed = true;
						processedEventIds.add(event.id);
					} catch {
						ctx.connection?.forgetSeen?.("outgoing-peer-lists", event.id);
					}
				}
				if (changed) bumpMessagingActivity();
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.outgoingPeerList.handleMessage);
	}
	if (key === outgoingPeerListKey) return;
	const prev = outgoingPeerListKey;
	outgoingPeerListKey = key;
	if (!key) {
		if (prev) ctx.subs.outgoingPeerList.unsubscribe("outgoing-peer-lists");
		return;
	}
	ctx.subs.outgoingPeerList.subscribe("outgoing-peer-lists", [{ authors: next, kinds: [3] }]);
}
