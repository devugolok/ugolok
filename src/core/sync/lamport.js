import { db } from '../store/database.js';

// Math.max(...values) кладёт каждый элемент в аргументы вызова.
// История длиннее предела стека бросает RangeError вместо числа.
export function maxOf(values) {
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const n = values[i];
    if (n > max) max = n;
  }
  return max;
}

export function createLamportClock(initialValue = 0) {
  let value = initialValue;
  return {
    tick() {
      value += 1;
      return value;
    },
    receive(remoteT) {
      value = Math.max(value, remoteT) + 1;
      return value;
    },
    getValue() {
      return value;
    }
  };
}

// ownerPubkey (owner-scoping, db.version(11)) — найдено реальным использованием
// (мультиаккаунт в разных вкладках одного браузера/origin): без фильтра здесь
// max(lamportTs) считался по messages ВСЕХ локальных аккаунтов разом.
export async function computeInitialLamportValue(ownerPubkey) {
  const messages = await db.table('messages').where('ownerPubkey').equals(ownerPubkey).toArray();
  const maxLamportTs = messages.length > 0 ? maxOf(messages.map((msg) => msg.lamportTs)) : 0;
  // Строка clock — уже выданный тик, которого в messages ещё может не быть
  // (обрыв между тиком и записью сообщения). Старт ниже неё повторил бы номер.
  const stored = await db.table('clock').get([ownerPubkey, 'lamport']);
  const storedValue = typeof stored?.value === 'number' ? stored.value : 0;
  return Math.max(maxLamportTs + 1, storedValue);
}

export async function persistLamportValue(ownerPubkey, value) {
  await db.table('clock').put({ ownerPubkey, id: 'lamport', value });
}
