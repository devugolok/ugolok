// Часы Лэмпорта сеанса (порядок сообщений). Вынесено из transport.js без изменений
// (transport-decomposition.md, шаг 1); фасад transport.js реэкспортирует обе функции.
import { createLamportClock, computeInitialLamportValue, persistLamportValue } from "../../../core/sync/lamport.js";

// Единый Lamport-счётчик на сессию (TECH.md §4.4) — НЕ создаётся заново в каждом
// компоненте/вызове, иначе несколько независимых счётчиков нарушат причинный порядок
// между permission-событиями (PermissionEditor монтируется многократно — по разу на
// контакт/группу). Ленивая инициализация: computeInitialLamportValue() читает
// фактические данные при первом обращении, не доверяет только persisted-значению
// (тот же принцип, что lamport.js, этап 19).
// lamportClockOwner (найдено реальным использованием, мультиаккаунт в разных вкладках
// ОДНОГО браузера/origin — тот же класс пробела, что owner-scoping messages/mlsGroups
// на этапе 25): без сброса при смене владельца этот module-level singleton пережил бы
// логин ДРУГИМ локальным аккаунтом в той же вкладке — второй пользователь получал бы
// тики, продолжающие счётчик первого.
let lamportClock = null;
let lamportClockOwner = null;

async function ensureLamportClock(ownerPubkey) {
	if (!lamportClock || lamportClockOwner !== ownerPubkey) {
		lamportClock = createLamportClock(await computeInitialLamportValue(ownerPubkey));
		lamportClockOwner = ownerPubkey;
	}
	return lamportClock;
}

export async function nextLamportTick(ownerPubkey) {
	const clock = await ensureLamportClock(ownerPubkey);
	const value = clock.tick();
	await persistLamportValue(ownerPubkey, value);
	return value;
}

// НАЙДЕНО РЕАЛЬНЫМ ИСПОЛЬЗОВАНИЕМ (не домысел): receive() (lamport.js, этап 19,
// L1 — уже покрыт юнит-тестами) нигде не вызывался на входящее сообщение — часы
// Алисы и Боба тикали НЕЗАВИСИМО, никогда не синхронизируясь. Из-за этого causally
// более позднее сообщение могло получить МЕНЬШИЙ lamportTs, чем уже отправленное
// сообщение собеседника (если тот дольше молчал/не писал), путая сортировку
// getChatHistory/loadChatWindow (lamportTs, senderPubkey, id) — реальный баг,
// найденный пользователем, не гипотетический. Вызывается на КАЖДОЕ входящее
// (живое kind 445 сообщение и зеркало) — receive() гарантирует value > max(текущий, remote).
export async function receiveLamportTick(ownerPubkey, remoteLamportTs) {
	const clock = await ensureLamportClock(ownerPubkey);
	const value = clock.receive(remoteLamportTs);
	await persistLamportValue(ownerPubkey, value);
	return value;
}
