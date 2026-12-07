// Миниатюра/иконка файла в списках («Файлы», «Полученные»). Общий компонент: раньше жил в files.jsx.
import { useState, useEffect, useRef } from "preact/hooks";
import { getManifest, getRange } from "../../domain/files/content.js";
import { getCachedManifest, putCachedManifest } from "../../domain/files/store.js";
import { getFileKeyFor, backfillMime } from "../signals/files.js";
import { isThumbnailable, createThumbnailBlob } from "../../domain/files/thumbnails.js";
import { registerPlayerFile, unregisterPlayerFile, filesContentSrc } from "../../domain/files/player-bridge.js";
import { extractVideoFrameFromSrc } from "../media/extract-video-poster.js";
import { createThumbnailQueue } from "../../domain/files/thumbnail-queue.js";
import { getMemoryCachedUrl, putMemoryCachedAttachment } from "../attachment-memory-cache.js";
import { uploadTarget } from "../../domain/files/servers.js";
import { getCachedThumb, putCachedThumb, thumbCacheKey } from "../../domain/files/thumb-cache.js";
import { getAudioTags } from "../../domain/media/audio-tags.js";
import { dbKeySig } from "../signals/auth.js";
import FileKindIcon from "./file-kind-icon.jsx";

// Общая на весь экран очередь — иначе каждая строка получила бы СВОЙ
// параллелизм, и общее число одновременных задач росло бы с числом видимых
// строк, а не оставалось 2-4 (ALGO.MD §15).
const thumbnailQueue = createThumbnailQueue(3);
// Кадр видео декодируется по одному. Три <video> сразу на телефоне
// замораживали открытие расшаренной папки, пока человек не «отошёл».
let videoThumbChain = Promise.resolve();

function afterVideoThumb(task) {
	const run = videoThumbChain.then(task, task);
	videoThumbChain = run.then(
		() => {},
		() => {},
	);
	return run;
}

// Миниатюра по видимости (IntersectionObserver) — задача 3.8 TASK.md.
// Манифест (mime/size) неизвестен из самого узла дерева (Node.blob — только
// дайджест, §4.1 TASK.md) — приходится сходить за ним (кэш в files_manifests,
// store.js, сперва; сеть — только если кэш пуст). Отмена — если строка
// покинула вьюпорт РАНЬШЕ, чем задание стартовало (thumbnail-queue.js);
// уже стартовавшее докручивается, не прерывается на середине.
// НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ (этап 53 И7 4.4-довесок): "отправитель видит
// маленькую фотку, получатель — нормальную". Причина — ключ кэша здесь
// (entry.blob = manifestDigest) СОВПАДАЛ с ключом, которым attachment-
// view.jsx кэширует ПОЛНОРАЗМЕРНОЕ вложение чата (тот же manifestDigest,
// если файл был отправлен через дедупликацию, И7 7.4 — один и тот же
// блоб). Миниатюра (200px, downscale) — не то же самое содержимое, что
// полный файл, но раньше делила с ним ОДИН слот в attachment-memory-
// cache.js — кто первым закэшировал (превью в "Файлы" или полный
// просмотр в чате), тот и "выигрывал" для ВСЕХ последующих чтений под
// этим digest'ом. THUMB_CACHE_PREFIX — отдельный неймспейс, чтобы
// уменьшенная и полная версии никогда не делили один ключ.
const THUMB_CACHE_PREFIX = "thumb:";

// Кадр видео для плитки «Файлов». Файл целиком не скачивается: кадр берётся через тот же мост
// /files-content/…, что и плеер — браузер читает только нужные диапазоны. Без service worker
// (нет моста) и при любой неудаче остаётся иконка.
async function videoFrameThumbnail(digest, manifest, fileKey, serverUrl) {
	if (typeof navigator === "undefined" || !navigator.serviceWorker?.controller) return null;
	// ifAbsent: плеер уже держит этот файл — второй <video> и снятая
	// регистрация ломали первое открытие ролика (404, играло со второго раза).
	const ticket = registerPlayerFile(digest, { manifest, fileKey, serverUrl }, { ifAbsent: true });
	if (ticket == null) return null;
	try {
		return await extractVideoFrameFromSrc(filesContentSrc(digest), manifest.mime);
	} finally {
		unregisterPlayerFile(digest, ticket);
	}
}

// resolveKey — как получить ключ файла (по умолчанию — свой файл; для доли — ключ из гранта).
// onManifest — что сделать с манифестом (по умолчанию — дозалить mime узлу «Файлов»).
// Сетевой сбой — не приговор: пока строка на экране, ещё до RETRIES попыток с
// паузой (раньше любая ошибка навсегда оставляла иконку до перезапуска).
const RETRIES = 3;
const RETRY_DELAY_MS = 4000;

export default function FileThumbnail({ entry, ownerPubkey, imgClass = "file-row-thumb", resolveKey, onManifest, maxDimension, serverUrl }) {
	// Крупная миниатюра (плитка) — свой ключ кэша: мелкая и крупная версии не делят слот.
	const cachePrefix = maxDimension ? `${THUMB_CACHE_PREFIX}${maxDimension}:` : THUMB_CACHE_PREFIX;
	const diskKey = thumbCacheKey(maxDimension || "s", entry.blob);
	const [url, setUrl] = useState(() => getMemoryCachedUrl(cachePrefix + entry.blob) ?? null);
	const [failed, setFailed] = useState(false);
	const elRef = useRef(null);
	const readUrl = serverUrl ?? uploadTarget();
	const serverKey = Array.isArray(readUrl) ? readUrl.join("\n") : readUrl || "";
	const serverKeyRef = useRef(serverKey);

	useEffect(() => {
		if (serverKeyRef.current === serverKey) return;
		serverKeyRef.current = serverKey;
		setFailed(false);
	}, [serverKey]);

	useEffect(() => {
		if (url || failed || !entry.blob) return;
		let handle = null;
		let cancelled = false;
		let visible = false;
		let attempts = 0;
		let retryTimer = null;
		const dbKey = dbKeySig.value;

		// Готовая миниатюра — в память (даже если строка уже ушла с экрана:
		// работа сделана, при возврате строки она возьмётся отсюда) и на диск.
		function keep(bytes, mime = "image/jpeg") {
			const u = putMemoryCachedAttachment(cachePrefix + entry.blob, bytes, mime);
			if (!cancelled) setUrl(u);
		}

		async function build() {
			let manifest = await getCachedManifest(ownerPubkey, entry.blob);
			if (!manifest) {
				manifest = await getManifest(entry.blob, { serverUrl: readUrl });
				await putCachedManifest(ownerPubkey, entry.blob, manifest);
			}
			// Этап E, E1-доп (DESIGN.md) — дозаливка mime старому узлу (⊥),
			// событийно: манифест и так уже резолвлен ради миниатюры. НЕ
			// блокирует саму миниатюру (fire-and-forget) — classCount обновится
			// к следующему открытию/перерисовке шапки, не в этом кадре.
			if (onManifest) onManifest(manifest);
			else if (entry.mime == null) backfillMime(entry.id, manifest.mime).catch(() => {});
			const mime = typeof manifest.mime === "string" ? manifest.mime : "";
			const isVideo = mime.startsWith("video/");
			const isAudio = mime.startsWith("audio/");
			if (!isThumbnailable(mime) && !isVideo && !isAudio) return null;
			const fileKey = await (resolveKey ? resolveKey() : getFileKeyFor(entry.blob));
			if (!fileKey) return null; // ключ ещё не персистирован/не наш файл
			let thumb;
			if (isVideo) thumb = await afterVideoThumb(() => videoFrameThumbnail(entry.blob, manifest, fileKey, readUrl));
			else if (isAudio) {
				// Обложка из тега mp3: читается только начало файла.
				const tags = await getAudioTags({ digest: entry.blob, key: fileKey, mime, servers: manifest.servers }, { serverUrl: readUrl });
				if (!tags?.cover) return null;
				thumb = await (maxDimension ? createThumbnailBlob(tags.cover.bytes, tags.cover.mime, maxDimension) : createThumbnailBlob(tags.cover.bytes, tags.cover.mime));
			} else {
				const bytes = await getRange(manifest, fileKey, 0, manifest.size, { serverUrl: readUrl });
				thumb = await (maxDimension ? createThumbnailBlob(bytes, mime, maxDimension) : createThumbnailBlob(bytes, mime));
			}
			if (thumb) putCachedThumb(ownerPubkey, dbKey, diskKey, thumb);
			return thumb;
		}

		function start() {
			if (handle || cancelled) return;
			attempts++;
			handle = thumbnailQueue.enqueue(build);
			handle.promise
				.then((thumbBytes) => {
					if (thumbBytes) keep(thumbBytes);
					else if (!cancelled) setFailed(true); // тип без миниатюры — это не сбой
				})
				.catch(() => {
					handle = null;
					if (cancelled) return;
					if (attempts >= RETRIES) setFailed(true);
					else retryTimer = setTimeout(() => visible && start(), RETRY_DELAY_MS);
				});
		}

		const observer = new IntersectionObserver(([observedEntry]) => {
			visible = observedEntry.isIntersecting;
			if (visible) start();
			else if (handle) {
				handle.cancel(); // не стартовавшая — снимается; стартовавшая доработает и сохранится
				handle = null;
			}
		});

		// Сначала диск: готовая миниатюра с прошлого запуска — без очереди и сети.
		// Нет кэша — не стартуем сеть и декод в том же кадре, что открытие папки:
		// на телефоне это и было зависание, пока очередь миниатюр не кончалась.
		let idleId = 0;
		let idleTimer = 0;
		function observeWhenIdle() {
			const start = () => {
				if (!cancelled && elRef.current) observer.observe(elRef.current);
			};
			if (typeof requestIdleCallback === "function") idleId = requestIdleCallback(start, { timeout: 700 });
			else idleTimer = setTimeout(start, 250);
		}
		getCachedThumb(ownerPubkey, dbKey, diskKey).then((hit) => {
			if (cancelled) return;
			if (hit) keep(hit.bytes, hit.mime);
			else observeWhenIdle();
		});

		return () => {
			cancelled = true;
			clearTimeout(retryTimer);
			clearTimeout(idleTimer);
			if (typeof cancelIdleCallback === "function" && idleId) cancelIdleCallback(idleId);
			observer.disconnect();
			handle?.cancel();
		};
	}, [entry.blob, url, failed, serverKey]);

	if (url) return <img src={url} alt="" class={imgClass} />;
	// ref — на обычный <span>, не напрямую на иконку: Icon* без forwardRef,
	// ref на него не долетает до DOM (найдено живой проверкой).
	return (
		<span ref={elRef} style={{ display: "inline-flex" }}>
			<FileKindIcon mime={entry.mime} />
		</span>
	);
}

