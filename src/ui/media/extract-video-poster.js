export function dataUrlFromJpegBytes(bytes) {
	return "data:image/jpeg;base64," + btoa(String.fromCharCode(...bytes));
}

async function blobToDataUrl(blob) {
	const buf = await blob.arrayBuffer();
	return dataUrlFromJpegBytes(new Uint8Array(buf));
}

function wait(ms) {
	return new Promise((resolve) => setTimeout(() => resolve("timeout"), ms));
}

function once(target, event) {
	return new Promise((resolve) => {
		target.addEventListener(event, () => resolve(event), { once: true });
	});
}

// Живой баг 2026-10-20: на Android WebView постер видео приходил ЧЁРНЫМ (3 КБ JPEG).
// preload="metadata" + "seeked" не гарантируют, что кадр уже декодирован: drawImage
// рисовал пустую поверхность. Теперь: preload="auto", после seeked ждём готовый кадр
// (requestVideoFrameCallback, иначе readyState >= HAVE_CURRENT_DATA / loadeddata),
// пробуем несколько точек (~min(1с, 10%) -> 25% -> 50%), почти однородно тёмный кадр
// отбрасываем. Ни одна точка не дала кадра — null: превью не заливаем, получатель
// вырежет кадр сам.
const HAVE_CURRENT_DATA = 2;
const DARK_MEAN_LUMA = 18; // 0..255
const DARK_MAX_SPREAD = 10; // стандартное отклонение яркости

// Кандидаты времени кадра. duration неизвестна/0 — единственная точка 0.
export function posterSeekTimes(duration) {
	const d = Number(duration);
	if (!Number.isFinite(d) || d <= 0) return [0];
	const first = Math.min(1, d * 0.1);
	const times = [first, Math.min(d * 0.25, Math.max(first, 3)), d * 0.5];
	const out = [];
	for (const t of times) {
		const clamped = Math.max(0, Math.min(t, Math.max(0, d - 0.05)));
		if (!out.some((x) => Math.abs(x - clamped) < 0.05)) out.push(clamped);
	}
	return out;
}

// data — RGBA (Uint8ClampedArray/Array). true — кадр почти однородно тёмный
// (чёрный кадр/несдекодированная поверхность). Семплируем не больше ~4096 пикселей.
export function isNearUniformDark(data) {
	if (!data || data.length < 4) return false;
	const pixels = Math.floor(data.length / 4);
	const step = Math.max(1, Math.floor(pixels / 4096));
	let n = 0;
	let sum = 0;
	let sumSq = 0;
	for (let p = 0; p < pixels; p += step) {
		const i = p * 4;
		const y = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
		sum += y;
		sumSq += y * y;
		n++;
	}
	if (n === 0) return false;
	const mean = sum / n;
	const spread = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
	return mean < DARK_MEAN_LUMA && spread < DARK_MAX_SPREAD;
}

// Нарисованный canvas тёмный? Нет getImageData (тесты, tainted canvas) — не знаем, считаем
// кадр годным (прежнее поведение).
function canvasLooksDark(ctx, width, height) {
	if (typeof ctx.getImageData !== "function") return false;
	try {
		return isNearUniformDark(ctx.getImageData(0, 0, width, height).data);
	} catch {
		return false;
	}
}

function waitDecodedFrame(video, timeoutMs) {
	if (typeof video.readyState !== "number" && typeof video.requestVideoFrameCallback !== "function") {
		return Promise.resolve(true); // нечем проверить (тестовый двойник) — прежнее поведение
	}
	return new Promise((resolve) => {
		let done = false;
		const finish = (ok) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(ok);
		};
		const timer = setTimeout(() => finish(typeof video.readyState === "number" ? video.readyState >= HAVE_CURRENT_DATA : true), timeoutMs);
		if (typeof video.requestVideoFrameCallback === "function") {
			try {
				video.requestVideoFrameCallback(() => finish(true));
			} catch {
				// не поддержан для этого элемента — остаётся readyState
			}
		}
		if (typeof video.readyState === "number" && video.readyState >= HAVE_CURRENT_DATA && typeof video.requestVideoFrameCallback !== "function") {
			finish(true);
			return;
		}
		if (typeof video.addEventListener === "function") {
			const onData = () => {
				if (typeof video.readyState !== "number" || video.readyState >= HAVE_CURRENT_DATA) finish(true);
			};
			video.addEventListener("loadeddata", onData, { once: true });
			video.addEventListener("canplay", onData, { once: true });
		}
	});
}

// Общий шаг "открыть видео -> перемотать на кадр -> нарисовать в canvas ->
// закодировать JPEG" — извлечён из extractVideoPoster (MEDIA-PERF-TZ-5.md §3),
// чтобы extractVideoPosterCapture (сырые байты + duration/width/height
// для аплоада превью) не дублировал работу с <video>/<canvas>.
// Возвращает { blob, width, height, duration } исходного (не даунскейленного)
// videoWidth/videoHeight; null — годного кадра нет.
async function captureVideoFrame(file, options = {}) {
	if (!file || typeof file.type !== "string" || !file.type.startsWith("video/")) return null;

	const timeoutMs = options.timeoutMs ?? 4000;
	const frameTimeoutMs = options.frameTimeoutMs ?? Math.min(2500, timeoutMs);
	const maxWidth = options.maxWidth ?? 480;
	const jpegQuality = options.jpegQuality ?? 0.62;

	const makeVideo = options.makeVideo === undefined
		? (typeof document !== "undefined" ? () => document.createElement("video") : null)
		: options.makeVideo;
	const makeCanvas = options.makeCanvas === undefined
		? (typeof document !== "undefined" ? () => document.createElement("canvas") : null)
		: options.makeCanvas;
	const createObjectURL = options.createObjectURL ?? (typeof URL !== "undefined" && URL.createObjectURL ? URL.createObjectURL.bind(URL) : null);
	const revokeObjectURL = options.revokeObjectURL ?? (typeof URL !== "undefined" && URL.revokeObjectURL ? URL.revokeObjectURL.bind(URL) : null);

	// options.src — готовый адрес (мост /files-content/… для видео из «Файлов»): файла в руках нет,
	// браузер сам читает нужные диапазоны; object URL не создаём и не освобождаем.
	const externalSrc = typeof options.src === "string" && options.src ? options.src : null;
	if (!makeVideo || !makeCanvas || (!createObjectURL && !externalSrc)) return null;

	let objectUrl;
	let video;
	try {
		objectUrl = externalSrc ?? createObjectURL(file);
		video = makeVideo();
		video.muted = true;
		video.playsInline = true;
		// "auto", не "metadata": с metadata Android WebView отдаёт seeked без декодированного кадра.
		// Для моста «Файлов» оставляем metadata — там каждый байт идёт по сети.
		video.preload = externalSrc ? "metadata" : "auto";
		video.src = objectUrl;

		const meta = await Promise.race([once(video, "loadedmetadata"), wait(timeoutMs)]);
		if (meta === "timeout") return null;

		const duration = Number(video.duration) || 0;
		const times = options.seekTimes ?? posterSeekTimes(duration);
		const canvas = makeCanvas();
		const ctx = canvas.getContext && canvas.getContext("2d");
		if (!ctx) return null;

		for (const time of times) {
			video.currentTime = time;
			const seeked = await Promise.race([once(video, "seeked"), wait(timeoutMs)]);
			if (seeked === "timeout") continue;
			const decoded = await waitDecodedFrame(video, frameTimeoutMs);
			if (!decoded) continue;

			const srcW = video.videoWidth || maxWidth;
			const srcH = video.videoHeight || Math.round((srcW * 9) / 16);
			const width = Math.min(srcW, maxWidth) || 1;
			const height = Math.max(1, Math.round((srcH / srcW) * width));
			canvas.width = width;
			canvas.height = height;
			ctx.drawImage(video, 0, 0, width, height);
			if (canvasLooksDark(ctx, width, height)) continue;

			const blob = await new Promise((resolve) => {
				if (typeof canvas.toBlob !== "function") {
					resolve(null);
					return;
				}
				canvas.toBlob(resolve, "image/jpeg", jpegQuality);
			});
			if (!blob) return null;
			return { blob, width: video.videoWidth || width, height: video.videoHeight || height, duration };
		}
		return null;
	} catch {
		return null;
	} finally {
		if (video) video.src = "";
		if (objectUrl && !externalSrc && revokeObjectURL) revokeObjectURL(objectUrl);
	}
}

// Получатель: пришедшее превью (object/data URL) почти чёрное? Браузерная проверка через
// <img>+canvas, 64px. Нет DOM / ошибка декодирования — false (показываем как есть).
export async function isDarkImageUrl(url, { makeImage, makeCanvas, timeoutMs = 3000 } = {}) {
	const mkImg = makeImage ?? (typeof Image !== "undefined" ? () => new Image() : null);
	const mkCanvas = makeCanvas ?? (typeof document !== "undefined" ? () => document.createElement("canvas") : null);
	if (!url || !mkImg || !mkCanvas) return false;
	try {
		const img = mkImg();
		const loaded = new Promise((resolve) => {
			img.onload = () => resolve(true);
			img.onerror = () => resolve(false);
		});
		img.src = url;
		const ok = await Promise.race([loaded, wait(timeoutMs).then(() => false)]);
		if (!ok) return false;
		const w = 64;
		const h = Math.max(1, Math.round(((img.naturalHeight || 64) / (img.naturalWidth || 64)) * w));
		const canvas = mkCanvas();
		canvas.width = w;
		canvas.height = h;
		const ctx = canvas.getContext && canvas.getContext("2d");
		if (!ctx) return false;
		ctx.drawImage(img, 0, 0, w, h);
		return canvasLooksDark(ctx, w, h);
	} catch {
		return false;
	}
}

export async function extractVideoPoster(file, options = {}) {
	if (!file || typeof file.type !== "string" || !file.type.startsWith("video/")) return null;

	const maxBlobSize = options.maxBlobSize ?? 32768;

	if (Object.prototype.hasOwnProperty.call(options, "readyBlob")) {
		const readyBlob = options.readyBlob;
		if (!readyBlob || readyBlob.size > maxBlobSize) return null;
		try {
			return await blobToDataUrl(readyBlob);
		} catch {
			return null;
		}
	}

	const captured = await captureVideoFrame(file, options);
	if (!captured || captured.blob.size > maxBlobSize) return null;
	try {
		return await blobToDataUrl(captured.blob);
	} catch {
		return null;
	}
}

// MEDIA-PERF-TZ-5.md §3 — для дескриптора вложения (previewDigest/previewKey,
// putStream того же blob'а на Blossom, НЕ inline data:URL как у старого
// extractVideoPoster — тот больше не используется для НОВЫХ отправляемых
// сообщений, см. use-attachment-tray.js). Возвращает сырые JPEG-байты
// (для putStream) + метаданные видео, снятые БЕСПЛАТНО с того же
// loadedmetadata, что уже используется для кадра-постера.
export async function extractVideoPosterCapture(file, options = {}) {
	const captured = await captureVideoFrame(file, options);
	if (!captured) return null;
	return {
		bytes: new Uint8Array(await captured.blob.arrayBuffer()),
		mime: "image/jpeg",
		width: captured.width,
		height: captured.height,
		duration: captured.duration,
	};
}

// Миниатюра для плитки «Файлов»: кадр видео по адресу моста /files-content/… (читаются только
// нужные диапазоны, файл целиком не скачивается). null — кадр получить не удалось (иконка остаётся).
export async function extractVideoFrameFromSrc(src, mime, options = {}) {
	const captured = await captureVideoFrame({ type: mime }, { timeoutMs: 15000, maxWidth: 240, ...options, src });
	if (!captured) return null;
	return new Uint8Array(await captured.blob.arrayBuffer());
}
