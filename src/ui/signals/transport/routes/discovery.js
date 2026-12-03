// Отдел «Кто здесь»: снимок карточек kind 30073, живая лента и тик чистки по сроку.
// Вынесено из transport.js без изменений (transport-decomposition.md, шаги 4–10); соединение,
// проверка подписей и слот подписчика — через ctx; таймер останавливает teardown сеанса.
import { ctx } from "../ctx.js";
import { isNewEvent } from "../event-gate.js";
import { fetchProfiles } from "../queries.js";
import { createSubscriber } from "../../../../core/transport/subscriber.js";
import { oneShotRequest } from "../../../../core/transport/deadline.js";
import { db } from "../../../../core/store/database.js";
import { DISCOVERY_KIND, planDiscoverySnapshot, applyDiscoveryPlan, isCompleteDiscoverySnapshot } from "../../../../domain/discovery/discovery.js";
import { profiles, ensureProfilesFresh, refreshDiscoveryProfiles } from "../../contacts.js";

let discoveryExpiryTimer = null;

const DISCOVERY_EXPIRY_INTERVAL_MS = 30000;

// Этап 46 — раздел "Обзор". Тот же одноразовый REQ+EOSE паттерн, что fetchProfiles,
// но БЕЗ authors — первая широкая (не по конкретным pubkey) подписка в проекте:
// известное ограничение, не масштабируется без пагинации за пределы локальной сети/
// альфы (CONTRACTS.md, этап 46). content — от ЛЮБОГО чужого нетрастед pubkey,
// parseDiscoveryEvent сама защищается от мусора, но JSON.parse внутри неё может
// бросить на невалидном JSON — try/catch здесь же, тот же принцип, что fetchProfiles.
//
// НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ (этап 46-довесок): фильтр БЕЗ authors — ПОЛНЫЙ снимок
// сети на каждый вызов, а не инкрементальное дополнение (в отличие от
// fetchProfiles, где authors — известное подмножество). Раньше put() только
// добавлял/обновлял — событие, пропавшее с relay (автор больше не публикует,
// событие удалено вручную и т.п.), навсегда оставалось в локальном кэше и
// продолжало рисовать карточку. Теперь — реконсиляция: всё, чего НЕ было в
// ЭТОМ полном снимке, удаляется из локального кэша.
// Этап 2 (MESSAGE-DELIVERY-TZ.md, З2.3) — найдена по шаблону "new Promise +
// onEose", не входила в явный список ТЗ, но тот же класс дефекта (не было ни
// срока, ни очистки обработчика) — oneShotRequest закрывает оба разом.
export async function fetchDiscoveryProfiles() {
	if (!ctx.connection) {
		throw new Error("нет активного соединения — вызовите ensureConnected() перед fetchDiscoveryProfiles()");
	}

	// CONTRACTS.md §DISCOVERY, T3, вариант 1 — раньше здесь была реконсиляция
	// bulkDelete по отсутствию в снимке: инвариант П4 (relay-pool.js) считает
	// финальным ПЕРВЫЙ пришедший EOSE, поэтому при двух read-реле события
	// медленного реле, прибывшие ПОСЛЕ CLOSE от быстрого пустого реле, стирали
	// весь локальный кэш целиком (воспроизведено на стенде). Только put — срок
	// годности записи теперь обеспечивает visibleUntil (T4), не факт отсутствия
	// в очередном REQ. Инвариант П4 не тронут (вариант 2 — дороже, требует
	// собирать EOSE со всех read-реле пула — отложен, не нужен для этой
	// итерации).
	//
	// Карточка, которой больше нет на реле (удалена, истекла по NIP-40), раньше
	// жила в кэше до своего visibleUntil. Теперь её убирает planDiscoverySnapshot,
	// но только при ПОЛНОМ снимке — одно read-реле (isCompleteDiscoverySnapshot),
	// так что регрессия T3 с двумя реле не возвращается.
	const events = await oneShotRequest(ctx.connection, [{ kinds: [DISCOVERY_KIND] }], { timeoutMs: 10000, verifyBatch: ctx.verifyBatch });
	const cachedRows = await db.table("discoveryProfiles").toArray();
	const plan = planDiscoverySnapshot(cachedRows, events, { complete: isCompleteDiscoverySnapshot(ctx.connection, events) });
	await applyDiscoveryPlan(plan);
}

// Живая лента kind 30073. Панель читает тот же discoveryProfiles, что и экран,
// поэтому подписку поднимает startDiscoveryMaintenance из connect(), не монтирование
// экрана. Повторный вызов с экрана идемпотентен. Снимается в teardown().
export async function refreshLiveDiscoverySubscription(ownerPubkey) {
	if (!ctx.connection) return;
	if (!ctx.subs.discoveryLive) {
		ctx.subs.discoveryLive = createSubscriber(ctx.connection, {
			verifyBatch: ctx.verifyBatch,
			onBatch: async (events) => {
				// redelivery при resubscribe отсекает isNewEvent; невалидное событие
				// (visible:true без срока или со сроком дальше суток) не ложится в кэш,
				// а прежнюю карточку того же автора убирает — planDiscoverySnapshot.
				const fresh = events.filter((event) => isNewEvent(event.id));
				const authors = [...new Set(fresh.map((event) => event.pubkey))];
				const cachedRows = authors.length > 0 ? (await db.table("discoveryProfiles").bulkGet(authors)).filter(Boolean) : [];
				const plan = planDiscoverySnapshot(cachedRows, fresh);
				const changed = await applyDiscoveryPlan(plan);
				const newPubkeys = plan.puts.map((row) => row.pubkey).filter((pk) => !(pk in profiles.value));
				if (changed) await refreshDiscoveryProfiles(ownerPubkey);
				// CONTRACTS.md §DISCOVERY-REDESIGN, D4 — карточка, пришедшая живой
				// подпиской, оставалась безымянной (ContactIdentity рисует shortPubkey)
				// до перемонтирования экрана: refreshDiscoveryProfiles кладёт профиль в
				// discoveryProfiles, но не тянет САМ профиль (kind:0) нового pubkey.
				// Без {force:true} — это не первичная загрузка (та уже была в mount-
				// эффекте discovery.jsx с force:true), обычное "подтянуть, если не знаем".
				if (newPubkeys.length > 0) {
					await ensureProfilesFresh(newPubkeys, fetchProfiles);
				}
			},
		});
		ctx.connection.addMessageHandler(ctx.subs.discoveryLive.handleMessage);
	}
	ctx.subs.discoveryLive.subscribe("live-discovery", [{ kinds: [DISCOVERY_KIND] }]);
}

export function isDiscoveryExpiryTimerActive() {
	return discoveryExpiryTimer !== null;
}

// Сброс сеанса (teardown): тик чистки «Кто здесь» останавливается вместе с соединением.
export function stopDiscoveryMaintenance() {
	if (discoveryExpiryTimer) {
		clearInterval(discoveryExpiryTimer);
		discoveryExpiryTimer = null;
	}
}

// Панель читает discoveryProfiles на любом экране. Снимок с relay — best-effort:
// throw здесь раньше обрывал connect() до подписки на gift wrap, а повторный
// ensureConnected на уже живом пуле из connect() больше не входил.
export async function startDiscoveryMaintenance(ownerPubkey) {
	try {
		await refreshDiscoveryProfiles(ownerPubkey);
	} catch {
		// локальный кэш недоступен — живая подписка ниже всё равно нужна
	}
	try {
		await fetchDiscoveryProfiles();
		await refreshDiscoveryProfiles(ownerPubkey);
	} catch {
		// нет EOSE / нет соединения — не ронять вход
	}
	try {
		await refreshLiveDiscoverySubscription(ownerPubkey);
	} catch {
		// подписка не встала — тик ниже всё равно вычищает то, что уже в кэше
	}
	if (discoveryExpiryTimer) return;
	discoveryExpiryTimer = setInterval(() => {
		refreshDiscoveryProfiles(ownerPubkey).catch(() => {});
	}, DISCOVERY_EXPIRY_INTERVAL_MS);
	if (typeof discoveryExpiryTimer.unref === "function") discoveryExpiryTimer.unref();
}
