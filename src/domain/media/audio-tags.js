// Теги аудиофайла (обложка, название, исполнитель) по MediaRef — без
// скачивания файла целиком: getRange читает только начало, где лежит ID3v2.
// Если файл уже расшифрован в памяти (plaintext-cache) — берём оттуда.
// Результат мемоизирован по digest: обложка — object URL, живёт до закрытия
// вкладки (их немного: по одной на трек).
import { getManifest, getRange } from "../files/content.js";
import { resolveReadServers } from "../files/servers.js";
import { PRIORITY } from "../../core/transport/blossom-queue.js";
import { getPlaintextBytes } from "./plaintext-cache.js";
import { id3TagSize, parseId3 } from "./id3.js";

// Обложки больше этого не читаем — дороже, чем польза от картинки в плитке.
const MAX_TAG_BYTES = 4 * 1024 * 1024;

const memo = new Map();

async function readTag(ref, serverUrl) {
	const whole = getPlaintextBytes(ref.digest);
	if (whole) {
		const size = id3TagSize(whole);
		return size ? whole.subarray(0, Math.min(size, whole.length)) : null;
	}
	const servers = resolveReadServers(ref.servers, serverUrl);
	const manifest = await getManifest(ref.digest, { serverUrl: servers, priority: PRIORITY.PREVIEW });
	const head = await getRange(manifest, ref.key, 0, Math.min(10, manifest.size), { serverUrl: servers, priority: PRIORITY.PREVIEW });
	const size = id3TagSize(head);
	if (!size || size > MAX_TAG_BYTES) return null;
	return getRange(manifest, ref.key, 0, Math.min(size, manifest.size), { serverUrl: servers, priority: PRIORITY.PREVIEW });
}

// → { title, artist, album, coverUrl, cover: {bytes, mime} | null } или null
// (не mp3 с тегом, ошибка сети). cover — сырые байты для миниатюр «Файлов».
export function getAudioTags(ref, { serverUrl } = {}) {
	if (!ref?.digest || !ref.key || !ref.mime?.startsWith("audio/")) return Promise.resolve(null);
	const hit = memo.get(ref.digest);
	if (hit) return hit;
	const promise = (async () => {
		const tag = await readTag(ref, serverUrl);
		const parsed = tag && parseId3(tag);
		if (!parsed) return null;
		const coverUrl = parsed.cover ? URL.createObjectURL(new Blob([parsed.cover.bytes], { type: parsed.cover.mime })) : null;
		return { title: parsed.title, artist: parsed.artist, album: parsed.album, coverUrl, cover: parsed.cover ? { bytes: parsed.cover.bytes, mime: parsed.cover.mime } : null };
	})().catch(() => {
		memo.delete(ref.digest); // сеть — следующий вызов попробует снова
		return null;
	});
	memo.set(ref.digest, promise);
	return promise;
}
