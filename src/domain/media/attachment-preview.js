// MEDIA-PERF-TZ-5.md §3 — превью/постер генерируются ОДИН РАЗ при заливке
// (отправитель платит батареей/трафиком за всех получателей), не при каждом
// открытии чата. Картинка -> уменьшенный JPEG; видео -> кадр-постер тем же
// кодеком + duration/width/height (снимаются бесплатно с того же
// loadedmetadata, что extract-video-poster.js уже использует).
//
// НЕ переиспользует src/domain/files/thumbnails.js::createThumbnailBlob —
// разные домены (превью вложения СООБЩЕНИЯ vs миниатюра списка "Файлы",
// files.jsx) с разными константами (640px/q0.72 здесь, 200px/q0.7 там);
// совпадение реализации (createImageBitmap+OffscreenCanvas) поверхностное,
// эволюционировать могут независимо.
import { extractVideoPosterCapture } from "../../ui/media/extract-video-poster.js";

// Живая жалоба: «в переписке до открытия — очень плохое качество». Было 320px/q0.6 (10-20 КБ):
// пузырь на телефоне ~340 CSS-px при DPR 2-3 — это 700-1000 физических пикселей, 320 растягивались
// втрое. Теперь 640px/q0.72 (порядка 40-70 КБ): заметно чётче и всё ещё на порядок легче оригинала.
// Действует на НОВЫЕ отправки (превью строится при заливке); у старых вложений превью прежнее/нет.
export const PREVIEW_MAX_DIMENSION = 640; // px
export const PREVIEW_JPEG_QUALITY = 0.72;
const PREVIEW_MIME = "image/jpeg";

// source — исходная картинка: File/Blob (путь заливки с диска — браузер
// декодирует прямо из файла, без второго чтения целиком в память JS) или
// Uint8Array (аватары и прочие пути, где байты уже в руках).
export async function createImagePreviewBytes(source, mime, maxDimension = PREVIEW_MAX_DIMENSION) {
	const sourceBlob = source instanceof Uint8Array ? new Blob([source], { type: mime }) : source;
	const bitmap = await createImageBitmap(sourceBlob);
	try {
		const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
		const width = Math.max(1, Math.round(bitmap.width * scale));
		const height = Math.max(1, Math.round(bitmap.height * scale));
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext("2d");
		ctx.drawImage(bitmap, 0, 0, width, height);
		const outBlob = await canvas.convertToBlob({ type: PREVIEW_MIME, quality: PREVIEW_JPEG_QUALITY });
		return { bytes: new Uint8Array(await outBlob.arrayBuffer()), mime: PREVIEW_MIME, width, height };
	} finally {
		bitmap.close();
	}
}

// Единая точка входа — attachments.js зовёт ЭТУ функцию, не разбирая
// картинка перед ней или видео. Возвращает null, если у типа файла нет
// превью (аудио/документ) ИЛИ генерация не удалась (битый файл, отказ
// canvas/video) — ЛЮБАЯ ошибка здесь гасится молча: контракт (§3) запрещает
// срывать заливку оригинала из-за отказа превью, вызывающая сторона трактует
// null как "заливаем без превью", не как исключение.
export async function generateAttachmentPreview({ bytes, file, mime }) {
	try {
		if (typeof mime === "string" && mime.startsWith("image/")) {
			const source = file ?? bytes;
			if (!source) return null;
			const preview = await createImagePreviewBytes(source, mime);
			return { bytes: preview.bytes, mime: preview.mime, width: preview.width, height: preview.height };
		}
		if (typeof mime === "string" && mime.startsWith("video/") && file) {
			const captured = await extractVideoPosterCapture(file);
			if (!captured) return null;
			return { bytes: captured.bytes, mime: captured.mime, width: captured.width, height: captured.height, duration: captured.duration };
		}
		return null;
	} catch {
		return null;
	}
}
