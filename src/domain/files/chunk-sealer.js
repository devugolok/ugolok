// «Запечатывание» файла для заливки: чтение среза -> шифрование чанка ->
// digest чанка (для манифеста) -> накопительный SHA-256 всего блоба (адрес в
// Blossom). Один и тот же код работает и в crypto.worker.js (по умолчанию), и
// в главном потоке (тесты, подставленный encryptChunk).
//
// Раньше stream-upload.js шифровал в воркере, а ОБА прохода SHA-256 по
// шифротексту (весь блоб и каждый чанк) делал в главном потоке: на телефоне это
// ~23 МБ хеширования на 11-мегабайтное видео рядом с отрисовкой и снятием
// кадра для превью (замер 2026-10-21: подготовка ~15 с из ~20). Теперь главный
// поток только раскладывает готовые чанки.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { encryptChunk as defaultEncrypt } from "./crypto.js";

async function toBytes(input) {
	if (input instanceof Uint8Array) return input;
	if (input && typeof input.arrayBuffer === "function") return new Uint8Array(await input.arrayBuffer());
	throw new TypeError("chunk-sealer: ожидался Blob или Uint8Array");
}

// encrypt(bytes, fileKey, index) -> Uint8Array | Promise<Uint8Array>.
export function createChunkSealer(encrypt = defaultEncrypt) {
	const hasher = sha256.create();
	let nextIndex = 0;
	let finished = false;
	return {
		// Порядок обязателен: накопительный хеш блоба — по чанкам подряд.
		async seal(input, fileKey, index) {
			if (finished) throw new Error("chunk-sealer: уже завершён");
			if (index !== nextIndex) throw new Error(`chunk-sealer: чанк ${index} вне очереди (ждали ${nextIndex})`);
			nextIndex++;
			const plain = await toBytes(input);
			const cipher = await encrypt(plain, fileKey, index);
			hasher.update(cipher);
			return { cipher, digest: bytesToHex(sha256(cipher)) };
		},
		finish() {
			finished = true;
			return bytesToHex(hasher.digest());
		},
	};
}
