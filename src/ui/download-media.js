// Скачать расшифрованный файл на устройство. Тот же путь, что «Скачать» у вложения
// чата: байты через getRange, запись через platform.files.saveAs. На Android WebView
// ссылка <a download> молча ничего не делает, поэтому отдельной ссылки нет.
import { getManifest, getRange } from "../domain/files/content.js";
import { uploadTarget } from "../domain/files/servers.js";
import { getPlatform } from "../platform/index.js";

export async function downloadMediaRef(mediaRef, deps = {}) {
	if (!mediaRef?.digest || !mediaRef.key) throw new Error("file key missing");
	const serverUrl = deps.serverUrl ?? uploadTarget();
	const getManifestFn = deps.getManifest ?? getManifest;
	const getRangeFn = deps.getRange ?? getRange;
	const saveAs = deps.saveAs ?? ((file) => getPlatform().files.saveAs(file));
	const manifest = await getManifestFn(mediaRef.digest, { serverUrl });
	const bytes = await getRangeFn(manifest, mediaRef.key, 0, manifest.size, { serverUrl });
	const name = mediaRef.name || manifest.name || "file";
	await saveAs({ name, mime: mediaRef.mime || manifest.mime || "application/octet-stream", data: bytes });
}
