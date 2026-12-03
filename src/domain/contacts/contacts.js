import { sign } from '../../core/crypto/sign.js';
import { getPublicKey } from '../../core/crypto/keys.js';
import { encrypt as nip44Encrypt, decrypt as nip44Decrypt } from '../../core/crypto/nip44.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export function buildContactListEvent(privKey, pubkeys, createdAt = Math.floor(Date.now() / 1000)) {
  const eventTemplate = {
    kind: 3,
    tags: pubkeys.map(pk => ['p', pk]),
    content: '',
    created_at: createdAt
  };
  return sign(eventTemplate, privKey);
}

export function parseContactListEvent(event) {
  return event.tags.filter(t => t[0] === 'p').map(t => t[1]);
}

export function addContact(pubkeys, newPubkey) {
  if (!pubkeys.includes(newPubkey)) {
    return [...pubkeys, newPubkey];
  }
  return pubkeys.slice();
}

export function removeContact(pubkeys, pubkeyToRemove) {
  const index = pubkeys.indexOf(pubkeyToRemove);
  if (index !== -1) {
    return pubkeys.filter((_, i) => i !== index);
  }
  return pubkeys.slice();
}

// Блокировки — закрытые (NIP-51, «private items»): p-теги лежат в content,
// зашифрованном NIP-44 самому себе, публичных тегов нет. Раньше kind 10000 был
// публичным, и любой читатель реле видел, кого владелец заблокировал.
export function buildMuteListEvent(privKey, pubkeys, createdAt = Math.floor(Date.now() / 1000)) {
  const ownPubHex = bytesToHex(getPublicKey(privKey));
  const items = pubkeys.map(pk => ['p', pk]);
  const eventTemplate = {
    kind: 10000,
    tags: [],
    content: nip44Encrypt(JSON.stringify(items), privKey, ownPubHex),
    created_at: createdAt
  };
  return sign(eventTemplate, privKey);
}

// Читает и закрытую часть (content), и публичные p-теги (старые списки и
// другие клиенты). Закрытую часть без ключа или с нерасшифровываемым content
// не угадываем — бросаем: применить такой список значило бы молча снять все
// блокировки (reconcileList переводит в NONE всех, кого нет в списке).
export function parseMuteListEvent(event, privKey) {
  const result = event.tags.filter(t => t[0] === 'p').map(t => t[1]);
  if (event.content) {
    if (!privKey) throw new Error('kind 10000: закрытый список без ключа');
    const ownPubHex = bytesToHex(getPublicKey(privKey));
    const items = JSON.parse(nip44Decrypt(event.content, privKey, event.pubkey || ownPubHex));
    if (!Array.isArray(items)) throw new Error('kind 10000: закрытая часть не массив тегов');
    for (const tag of items) {
      if (Array.isArray(tag) && tag[0] === 'p' && typeof tag[1] === 'string' && !result.includes(tag[1])) result.push(tag[1]);
    }
  }
  return result;
}

// Список ещё в старом, публичном виде — его нужно переиздать закрытым.
export function muteListHasPublicItems(event) {
  return Array.isArray(event?.tags) && event.tags.some(t => t[0] === 'p');
}

export function isBlocked(blockedPubkeys, pubkey) {
  return blockedPubkeys.includes(pubkey);
}
