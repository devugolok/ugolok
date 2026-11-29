import { wrapEvent } from "nostr-tools/nip59";
import { getEventHash, verifyEvent } from "nostr-tools/pure";
import { decrypt } from "./nip44.js";

const SEAL_KIND = 13;

export function wrap(rumorTemplate, privateKey, recipientPublicKey) {
  return wrapEvent(rumorTemplate, privateKey, recipientPublicKey);
}

// nostr-tools unwrapEvent только дважды расшифровывает NIP-44 и возвращает JSON.
// Подпись печати (kind 13) и равенство rumor.pubkey === seal.pubkey там не
// проверяются, поэтому чужой ключ может положить в слух любой pubkey.
export function unwrap(giftWrap, privateKey) {
  if (!giftWrap || typeof giftWrap.content !== "string" || typeof giftWrap.pubkey !== "string") {
    throw new Error("nip59: gift wrap без content или pubkey");
  }
  const seal = JSON.parse(decrypt(giftWrap.content, privateKey, giftWrap.pubkey));
  if (!seal || seal.kind !== SEAL_KIND || !verifyEvent(seal)) {
    throw new Error("nip59: печать не подписана");
  }
  const rumor = JSON.parse(decrypt(seal.content, privateKey, seal.pubkey));
  if (!rumor || typeof rumor.pubkey !== "string" || rumor.pubkey !== seal.pubkey) {
    throw new Error("nip59: pubkey слуха не совпадает с печатью");
  }
  if (rumor.id !== getEventHash(rumor)) {
    throw new Error("nip59: id слуха не сходится");
  }
  return rumor;
}
