// Дескриптор вложения может помнить blossom, куда файл залили (поле servers).
// У файла, залитого до сопряжения или старым клиентом, поля нет. Если чтение
// с активного blossom сорвалось голым NetworkError / Failed to fetch /
// Load failed, браузер так прячет чужой ответ (часто 404 без CORS) — в том
// числе когда подсказка уже называет активный сервер, а блоба там нет.
// Живой клиент оставлял английский текст, если у ошибки уже был .key или
// ненулевой .status, либо имя AbortError: проверка текста шла после этого.
// Голый текст браузера важнее этих меток. Другой сетевой отказ (HTTP-статус,
// таймаут своим текстом), когда подсказка называет активный сервер, остаётся
// сетевым. Байты с чужого blossom не подтягиваем и старые файлы не переносим.
import { DomainError } from "../errors.js";
import { sanitizeServerHint, uploadTarget } from "./servers.js";

const OPAQUE_FETCH = /NetworkError when attempting to fetch resource|^Failed to fetch\b|^Load failed\b/i;

export function isOpaqueBlobFetchMessage(err) {
	return OPAQUE_FETCH.test(String(err?.message ?? ""));
}

export function isOpaqueBlobFetchError(err) {
	if (!err) return false;
	// Текст браузера — раньше .key / .status / AbortError. Иначе человек
	// видит голый NetworkError, хотя чтение блоба уже сорвалось.
	if (isOpaqueBlobFetchMessage(err)) return true;
	if (err.name === "AbortError" || err.key) return false;
	if (err.status != null && err.status !== 0) return false;
	return err instanceof TypeError && err.code === "network-failed";
}

// activeUrl — текущее хранилище. По умолчанию uploadTarget() на момент ошибки.
export function foreignBlobError(err, hintedServers, activeUrl = uploadTarget()) {
	if (!isOpaqueBlobFetchError(err)) return err;
	const active = sanitizeServerHint(activeUrl)[0] ?? "";
	if (!active) return err;
	// Голый NetworkError / Failed to fetch / Load failed — фраза про другой
	// сервер, даже если подсказка называет активный blossom. Иной отказ с
	// кодом network-failed при такой подсказке остаётся сетевым.
	if (!isOpaqueBlobFetchMessage(err)) {
		const hinted = sanitizeServerHint(hintedServers);
		if (hinted.includes(active)) return err;
	}
	const wrapped = new DomainError("Файл лежит на другом сервере и поэтому недоступен", "errors.fileOnAnotherServer");
	wrapped.cause = err;
	return wrapped;
}

export function isFileOnAnotherServer(err) {
	return err?.key === "errors.fileOnAnotherServer";
}

// Подсказка дескриптора перечисляет серверы, и активного среди них нет.
// Пустая подсказка ничего не доказывает — это решает уже сорвавшееся чтение.
export function listedOnlyElsewhere(servers, activeUrl = uploadTarget()) {
	const hinted = sanitizeServerHint(servers);
	if (hinted.length === 0) return false;
	const active = sanitizeServerHint(activeUrl)[0] ?? "";
	if (!active) return false;
	return !hinted.includes(active);
}

// Память на сессию: лента не рисует плеер заново, пока компонент пересоздаётся.
const foreignDigests = new Set();
const localDigests = new Set();

export function rememberForeignDigest(digest) {
	if (typeof digest === "string" && digest) foreignDigests.add(digest);
}

export function isRememberedForeignDigest(digest) {
	return typeof digest === "string" && foreignDigests.has(digest);
}

export function rememberLocalDigest(digest) {
	if (typeof digest === "string" && digest) localDigests.add(digest);
}

export function isRememberedLocalDigest(digest) {
	return typeof digest === "string" && localDigests.has(digest);
}

export function resetForeignDigestMemory() {
	foreignDigests.clear();
	localDigests.clear();
}

// Лента уже знает, что файл не открыть, и зонд не нужен. Картинку и ролик так
// не решаем: активного blossom может не быть в дескрипторе, а файл всё равно
// открывается с сервера из дескриптора или из локальной копии (NAY-161,
// NAY-165). Это проверяет activeManifestIsForeign. На свой blossom файл не
// переносим.
export function knownForeignAttachment(attachment) {
	if (isRememberedForeignDigest(attachment?.manifestDigest)) return true;
	if (attachment?.type === "video" || attachment?.type === "image") return false;
	return listedOnlyElsewhere(attachment?.servers);
}
