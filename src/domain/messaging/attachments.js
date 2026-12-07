// Замена domain/attachments/upload.js (этап 53 И7, задача 7.4 — снятие
// фасада, DESIGN.md "Этап 53, И7, задача 7.4"). Шифрование/загрузка/чтение
// содержимого — ПОЛНОСТЬЮ переиспользуют domain/files/content.js (putStream/
// getManifest/getRange), ничего в content.js не меняется. Единственное, что
// добавляет этот модуль — messaging-специфичная форма дескриптора вложения
// (type/manifestDigest/fileKey-base64/mime/size/name, тот же набор полей,
// что было у старого {type,sha256,blossomUrl,encryptionKey,mime,size,name},
// просто источник ключа/адресации — content-addressed чанкованное хранилище
// files, а не отдельное whole-file шифрование attachments).
import { putStream, getManifest, getRange } from "../files/content.js";
import { foreignBlobError } from "../files/foreign-blob.js";
import { resolveReadServers, sanitizeServerHint } from "../files/servers.js";
import { recordUploads, newGroupId } from "../uploads/journal.js";
import { putFileStreaming } from "../files/stream-upload.js";
import { validateAttachment } from "../files/attachment-validation.js";
import { classOf } from "../media/media-ref.js";
import { generateAttachmentPreview } from "../media/attachment-preview.js";

function base64FromBytes(bytes) {
	return btoa(String.fromCharCode(...bytes));
}

function base64ToBytes(str) {
	return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}

// Этап A медиа-подсистемы (MEDIA-SPEC.md §3.1) — classOf единственное место
// классификации mime; "other" -> "file" сохраняет уже принятый в дескрипторах
// и сохранённых сообщениях словарь, менять его нельзя (не новый формат).
function attachmentTypeFromMime(mime) {
	const c = classOf(mime);
	return c === "other" ? "file" : c;
}

// ТЗ-03 — запись залитых блобов в журнал. journal = {purpose, target, group?} от вызывающего
// (контекст беседы); без него (аватары каналов старых вызовов, тесты) — ничего не пишем.
// roles: как называть блобы (content/manifest либо preview/previewManifest).
async function journalBlobs(journal, blobs, roles, { name, serverUrl, group }) {
	if (!journal?.purpose) return;
	await recordUploads(
		blobs.map((b) => ({
			hash: b.hash,
			size: b.size,
			role: roles[b.role] ?? b.role,
			purpose: journal.purpose,
			target: journal.target,
			group,
			name,
			server: serverUrl,
		})),
	);
}

// MEDIA-PERF-TZ-5.md §3 — превью/постер, отдельный маленький putStream ТЕМ ЖЕ
// serverUrl/privateKey/options (тот же сервер, тот же signal — отмена заливки
// оригинала отменяет и превью). ВЕСЬ блок (генерация И заливка) — под одним
// try/catch: generateAttachmentPreview сама гасит свои ошибки (возвращает
// null), но options.generatePreview — открытая DI-точка (тесты, будущие
// вызывающие) и НЕ обязана быть настолько же осторожной — контракт "отказ
// превью не должен срывать оригинал" должен держаться независимо от того,
// насколько defensively написан конкретный generate().
// ТЗ-05 §4: куда файл реально залит. Необязательное поле — сообщения без него читаются как раньше.
function serverHint(serverUrl) {
	const servers = sanitizeServerHint(serverUrl);
	return servers.length > 0 ? { servers } : {};
}

// Генерация превью стартует ДО заливки оригинала и идёт параллельно с ней
// (живой замер 2026-10-20: кадр видео снимался ~10 с ПОСЛЕ 30-секундного PUT).
// Ошибка генерации не всплывает и не срывает заливку — null = "без превью".
function stripPreviewOptions(options) {
	const { generatePreview: _g, ...rest } = options;
	return rest;
}

function startPreview(input, options) {
	const generate = options.generatePreview ?? generateAttachmentPreview;
	try {
		return Promise.resolve(generate(input)).catch(() => null);
	} catch {
		return Promise.resolve(null);
	}
}

async function withPreview(descriptor, previewPromise, serverUrl, privateKey, options, journalCtx) {
	// fileKey/generatePreview НЕ пробрасываются в putStream превью: fileKey —
	// оверрайд оригинала (share.js-подобные сценарии), превью ОБЯЗАНО получить
	// СВОЙ случайный ключ, не унаследованный (иначе превью и оригинал делили бы
	// пару ключ/nonce на чанк 0 — та же дыра, что проверялась в §9.1).
	const { fileKey: _origFileKeyOverride, generatePreview: _unused, ...putOptions } = options;
	try {
		const preview = await previewPromise;
		if (!preview) return descriptor;
		const { manifestDigest: previewDigest, fileKey: previewFileKey, blobs: previewBlobs } = await putStream(preview.bytes, {
			name: "preview.jpg",
			mime: preview.mime,
			serverUrl,
			privateKey,
			...putOptions,
		});
		if (journalCtx) await journalBlobs(options.journal, previewBlobs, { content: "preview", manifest: "previewManifest" }, journalCtx);
		return {
			...descriptor,
			previewDigest,
			previewKey: base64FromBytes(previewFileKey),
			...(preview.width ? { width: preview.width } : {}),
			...(preview.height ? { height: preview.height } : {}),
			...(preview.duration ? { duration: preview.duration } : {}),
		};
	} catch {
		return descriptor;
	}
}

// Путь "с диска" (chat.jsx/channel.jsx/channel-chat.jsx через use-attachment-tray.js) — реальная
// загрузка. putStream шифрует ЧАНКОВАНО (не целиком, как старый encryptFile) —
// побочный эффект: видео/аудио-вложения теперь МОГЛИ БЫ читаться через тот же
// Range-путь, что плеер "Файлы" (не реализовано этим проходом — вложения
// остаются eager whole-file чтением, attachment-view.jsx не меняет UX).
export async function uploadMessageAttachment(serverUrl, fileBytes, { mime, name }, privateKey, options = {}) {
	validateAttachment({ mime, size: fileBytes.length });
	const previewPromise = startPreview({ bytes: fileBytes, mime }, options);
	const { manifestDigest, fileKey, size, blobs } = await putStream(fileBytes, { name, mime, serverUrl, privateKey, ...stripPreviewOptions(options) });
	const descriptor = { type: attachmentTypeFromMime(mime), manifestDigest, fileKey: base64FromBytes(fileKey), mime, size, name, ...serverHint(serverUrl) };
	const journalCtx = { name, serverUrl, group: options.journal?.group ?? newGroupId() };
	await journalBlobs(options.journal, blobs, {}, journalCtx);
	return withPreview(descriptor, previewPromise, serverUrl, privateKey, options, journalCtx);
}

// Этап C медиа-подсистемы — тот же путь "с диска", но file — File|Blob, не
// Uint8Array: байты НЕ читаются в память целиком до загрузки (putFileStreaming
// сам делает срезы, Θ(C) память вместо Θ(S)). Используется use-attachment-
// tray.js::uploadAll — ЕДИНСТВЕННЫЙ вызывающий, у которого на входе реальный
// File (из <input type="file">), а не уже готовые байты (аватары чата/канала/
// профиля продолжают idти через uploadMessageAttachment — там bytes уже в
// руках вызывающей стороны, streaming для них не даёт выигрыша).
//
// Превью ни картинки, ни видео не читает файл целиком в память JS: картинку
// декодирует createImageBitmap(File), кадр видео снимает <video> по object-URL
// (extractVideoPosterCapture).
export async function uploadMessageAttachmentStreaming(serverUrl, file, { mime, name }, privateKey, options = {}) {
	validateAttachment({ mime, size: file.size });
	// Превью картинки декодируется прямо из File (createImageBitmap(Blob)) —
	// раньше здесь был file.arrayBuffer(): второе полное чтение файла параллельно
	// с шифрованием.
	const previewPromise = startPreview({ file, mime }, options);
	const { manifestDigest, fileKey, size, blobs } = await putFileStreaming(file, { name, mime, serverUrl, privateKey, ...stripPreviewOptions(options) });
	const descriptor = { type: attachmentTypeFromMime(mime), manifestDigest, fileKey: base64FromBytes(fileKey), mime, size, name, ...serverHint(serverUrl) };
	const journalCtx = { name, serverUrl, group: options.journal?.group ?? newGroupId() };
	await journalBlobs(options.journal, blobs, {}, journalCtx);
	return withPreview(descriptor, previewPromise, serverUrl, privateKey, options, journalCtx);
}

// Путь "из хранилища" (chat.jsx, 7.3, переделка этого прохода) — БЕЗ СЕТИ.
// Дедупликация (MATH.md §7: "передают Digest блоба, а не копию байтов") —
// собирает дескриптор из УЖЕ известных manifest+ключа узла "Файлы", не
// перезаливает и не порождает новый блоб. mime/size/name читаются ИЗ
// manifest (name может отличаться от node.displayName — вызывающая сторона
// решает, что показать; здесь буквально то, что было при заливке).
export function referenceStoredFile(manifestDigest, fileKeyBytes, manifest) {
	return {
		type: attachmentTypeFromMime(manifest.mime),
		manifestDigest,
		fileKey: base64FromBytes(fileKeyBytes),
		mime: manifest.mime,
		size: manifest.size,
		name: manifest.name,
	};
}

// Чтение (attachment-view.jsx через content-cache.js на промахе кеша) —
// eager, целиком в память (вложения чата не перематываются, в отличие от
// плеера "Файлы" — getRange(0, size) целиком оправдан тем же приёмом, что
// file-player.jsx для картинок, И7 довесок).
export async function downloadMessageAttachment({ manifestDigest, fileKey, servers }, options = {}) {
	const opts = { ...options, serverUrl: resolveReadServers(servers, options.serverUrl) };
	try {
		const manifest = await getManifest(manifestDigest, opts);
		return await getRange(manifest, base64ToBytes(fileKey), 0, manifest.size, opts);
	} catch (err) {
		throw foreignBlobError(err, servers);
	}
}
