import * as Comlink from "comlink";
import { verify } from "../core/crypto/sign.js";
import { encryptChunk } from "../domain/files/crypto.js";
import { createChunkSealer } from "../domain/files/chunk-sealer.js";

// Сеансы заливки (stream-upload.js): id -> createChunkSealer(). Срез файла
// приходит Blob-ом (клонирование дешёвое, байты читаются уже здесь),
// шифротекст уходит обратно переносом буфера, без копии.
const sealers = new Map();
let nextSealerId = 1;

const api = {
  batchVerify(events) {
    return events.map((event) => verify(event));
  },
  // Медиа-подсистема, этап C — потоковая загрузка чанков файла (CPU-bound
  // ChaCha20-Poly1305) вне главного потока, тот же приём, что batchVerify.
  encryptChunk(chunkBytes, fileKey, chunkIndex) {
    return encryptChunk(chunkBytes, fileKey, chunkIndex);
  },
  openSealer() {
    const id = nextSealerId++;
    sealers.set(id, createChunkSealer());
    return id;
  },
  async sealChunk(id, slice, fileKey, chunkIndex) {
    const sealer = sealers.get(id);
    if (!sealer) throw new Error("crypto.worker: нет сеанса " + id);
    const { cipher, digest } = await sealer.seal(slice, fileKey, chunkIndex);
    return Comlink.transfer({ cipher, digest }, [cipher.buffer]);
  },
  finishSealer(id) {
    const sealer = sealers.get(id);
    sealers.delete(id);
    if (!sealer) throw new Error("crypto.worker: нет сеанса " + id);
    return sealer.finish();
  },
  dropSealer(id) {
    sealers.delete(id);
  },
};

Comlink.expose(api);
