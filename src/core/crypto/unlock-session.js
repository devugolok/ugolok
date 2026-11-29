// Сессия браузера после ввода пароля. Пароль по-прежнему шифрует keystore.
// Пока человек не вышел и не простаивал дольше UNLOCK_IDLE_MS (тот же порог,
// что isIdle() в ui/signals/auth.js), повторное открытие вкладки поднимает
// ключ из IndexedDB и не показывает «Welcome back». В localStorage лежит
// только метка отзыва — сам ключ туда не пишется.
import { db } from "../store/database.js";

export const UNLOCK_IDLE_MS = 24 * 60 * 60 * 1000;
export const UNLOCK_REVOKED_STORAGE_KEY = "ugolok:unlockRevokedAt";

const TOUCH_MIN_INTERVAL_MS = 60 * 1000;

let activeId = null;
let lastWrittenAt = 0;
let lastNotedAt = 0;

function localStore() {
  try {
    const ls = globalThis.localStorage;
    if (!ls || typeof ls.getItem !== "function") return null;
    return ls;
  } catch {
    return null;
  }
}

function readRevoked() {
  const ls = localStore();
  if (!ls) return 0;
  const n = Number(ls.getItem(UNLOCK_REVOKED_STORAGE_KEY));
  return Number.isFinite(n) ? n : 0;
}

function writeRevoked(now) {
  const ls = localStore();
  if (!ls) return;
  try {
    ls.setItem(UNLOCK_REVOKED_STORAGE_KEY, String(now));
  } catch {
    // приватный режим или квота: остаётся стирание строки в IndexedDB
  }
}

function clearRevoked() {
  const ls = localStore();
  if (!ls) return;
  try {
    ls.removeItem(UNLOCK_REVOKED_STORAGE_KEY);
  } catch {
    // нет хранилища — отзыв и так не прочитается
  }
}

function copyKey(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  return null;
}

function revokedBlocks(nowWritten) {
  const revoked = readRevoked();
  return revoked > 0 && revoked >= nowWritten;
}

export function saveUnlockSession(id, loginName, privKey, now = Date.now()) {
  if (!id || !(privKey instanceof Uint8Array) || privKey.byteLength === 0) return Promise.resolve();
  clearRevoked();
  activeId = id;
  lastWrittenAt = now;
  lastNotedAt = now;
  const key = copyKey(privKey);
  return db.transaction("rw", db.table("unlockSession"), async () => {
    await db.table("unlockSession").put({ id, login: loginName ?? "", key, touchedAt: now });
    const others = await db.table("unlockSession").toArray();
    for (const row of others) {
      if (row.id !== id) await db.table("unlockSession").delete(row.id);
    }
  });
}

export async function resumeUnlockSession(now = Date.now()) {
  const revokedAt = readRevoked();
  const rows = await db.table("unlockSession").toArray();
  let best = null;
  for (const row of rows) {
    const key = copyKey(row.key);
    const touched = Number(row.touchedAt);
    const stale = !key || !Number.isFinite(touched) || touched <= revokedAt || now - touched > UNLOCK_IDLE_MS;
    if (stale) {
      await db.table("unlockSession").delete(row.id);
      continue;
    }
    const account = await db.table("keystore").get(row.id);
    if (!account) {
      await db.table("unlockSession").delete(row.id);
      continue;
    }
    if (!best || touched > best.touchedAt) best = { id: row.id, login: row.login ?? account.login ?? "", key, touchedAt: touched };
  }
  if (!best) {
    activeId = null;
    return null;
  }
  activeId = best.id;
  lastWrittenAt = now;
  lastNotedAt = now;
  await db.table("unlockSession").update(best.id, { touchedAt: now });
  return { id: best.id, login: best.login, key: best.key, touchedAt: now };
}

// Синхронная метка отзыва — до стирания строки. Иначе перезагрузка в той же
// вкладке (service worker ждёт lock и сразу reload) успевает прочитать ключ.
export function revokeUnlockSession(id, now = Date.now()) {
  activeId = null;
  // Без id это холостой lock() (экран пароля, таймер бездействия). Метку
  // отзыва не ставим: иначе вкладка без сессии погасила бы сессию в другой.
  if (!id) return Promise.resolve();
  writeRevoked(now);
  return db.table("unlockSession").delete(id).catch(() => {});
}

export function noteUnlockActivity(now = Date.now()) {
  if (!activeId) return Promise.resolve();
  if (revokedBlocks(lastWrittenAt)) {
    activeId = null;
    return Promise.resolve();
  }
  lastNotedAt = now;
  if (now - lastWrittenAt < TOUCH_MIN_INTERVAL_MS) return Promise.resolve();
  const id = activeId;
  lastWrittenAt = now;
  return db.table("unlockSession").update(id, { touchedAt: now }).catch(() => {});
}

export function flushUnlockActivity(now = Date.now()) {
  if (!activeId) return Promise.resolve();
  if (revokedBlocks(lastWrittenAt)) {
    activeId = null;
    return Promise.resolve();
  }
  if (lastNotedAt <= lastWrittenAt) return Promise.resolve();
  const id = activeId;
  const at = lastNotedAt || now;
  lastWrittenAt = at;
  return db.table("unlockSession").update(id, { touchedAt: at }).catch(() => {});
}
