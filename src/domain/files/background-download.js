// Фоновая докачка вложений. Открыли чат или канал — его вложения тихо
// скачиваются в постоянный кэш шифротекста (blob-cache.js, IndexedDB,
// 400 МБ с вытеснением старого), пока человек ходит по другим экранам.
// Потом просмотр картинки и плеер берут чанки из кэша, а не из сети.
//
// Безопасность: кладётся только ШИФРОТЕКСТ, тот же, что уже кэширует
// обычный просмотр; расшифрованное на диск не пишется. Каждый чанк
// проверяется по digest манифеста (prefetchCipherChunks).
//
// Трафик: режим из настроек — "always" | "wifi" | "never" (по умолчанию
// "wifi"). Тип сети знает только Android (navigator.connection.type);
// на компьютере он неизвестен — считаем сеть безлимитной. Включённая в
// системе экономия трафика (saveData) останавливает докачку в любом режиме,
// кроме "always".
//
// Очередь — на уровне модуля, не компонента: уход с экрана докачку не
// прерывает. Файлы — по одному, новые первыми, каждый не больше
// MAX_FILE_BYTES. Запросы идут с PRIORITY.BACKGROUND — очередь Blossom
// даёт им не больше двух слотов и только когда больше некому.
import { getManifest, prefetchCipherChunks } from "./content.js";
import { getFilesBlobsOwner } from "./blob-cache.js";
import { resolveReadServers } from "./servers.js";
import { PRIORITY } from "../../core/transport/blossom-queue.js";

export const AUTO_DOWNLOAD_MODES = ["always", "wifi", "never"];
export const DEFAULT_AUTO_DOWNLOAD_MODE = "wifi";
export const MAX_FILE_BYTES = 60 * 1024 * 1024;
// Сколько последних вложений одного экрана ставить в очередь за раз.
export const MAX_PER_SCREEN = 15;

let mode = DEFAULT_AUTO_DOWNLOAD_MODE;
const queue = []; // { manifestDigest, servers }
const seen = new Set(); // digest, уже поставленные в этой сессии
let running = false;
let generation = 0; // сброс очереди (смена аккаунта/блокировка) обрывает текущий цикл

export function setAutoDownloadMode(next) {
	mode = AUTO_DOWNLOAD_MODES.includes(next) ? next : DEFAULT_AUTO_DOWNLOAD_MODE;
	if (mode === "never") cancelBackgroundDownloads();
}

export function getAutoDownloadMode() {
	return mode;
}

// connection — navigator.connection (параметр ради тестов).
export function isMeteredConnection(connection = typeof navigator !== "undefined" ? navigator.connection : undefined) {
	if (!connection) return false;
	if (connection.saveData) return true;
	return connection.type === "cellular";
}

export function autoDownloadAllowed(connection) {
	if (mode === "never") return false;
	if (mode === "always") return true;
	return !isMeteredConnection(connection);
}

// attachments — вложения в порядке ленты (старые первыми); берутся
// последние MAX_PER_SCREEN, свежие уходят в очередь первыми.
export function enqueueBackgroundDownloads(attachments) {
	if (!autoDownloadAllowed()) return;
	const fresh = [];
	for (const a of attachments.slice(-MAX_PER_SCREEN).reverse()) {
		if (!a?.manifestDigest || a.voice || seen.has(a.manifestDigest)) continue;
		if (typeof a.size === "number" && a.size > MAX_FILE_BYTES) continue;
		seen.add(a.manifestDigest);
		fresh.push({ manifestDigest: a.manifestDigest, servers: a.servers });
	}
	if (fresh.length === 0) return;
	// Новый экран важнее недокачанного старого — его файлы встают в начало.
	queue.unshift(...fresh);
	if (!running) run(generation);
}

export function cancelBackgroundDownloads() {
	queue.length = 0;
	seen.clear();
	generation++;
}

export function backgroundDownloadStats() {
	return { mode, queued: queue.length, running };
}

async function run(gen) {
	running = true;
	try {
		while (queue.length > 0 && gen === generation) {
			// Кэш принадлежит владельцу: без него (заблокировали) класть некуда.
			if (!getFilesBlobsOwner() || !autoDownloadAllowed()) {
				queue.length = 0;
				break;
			}
			const job = queue.shift();
			try {
				const serverUrl = resolveReadServers(job.servers);
				const manifest = await getManifest(job.manifestDigest, { serverUrl, priority: PRIORITY.BACKGROUND });
				if (gen !== generation || manifest.size > MAX_FILE_BYTES) continue;
				await prefetchCipherChunks(manifest, [...manifest.chunks.keys()], { serverUrl, priority: PRIORITY.BACKGROUND });
			} catch {
				// Не получилось — не беда: откроют файл, он скачается обычным путём.
			}
		}
	} finally {
		running = false;
	}
}
