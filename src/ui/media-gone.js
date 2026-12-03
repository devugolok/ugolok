// acquireMediaUrl для просмотрщика: если сервер ответил 404 на байты файла из
// «Файлов» (их освободили с другого устройства или они пропали), файл
// помечается «стёрт с сервера» и исчезает из списка (markBlobGone). Ошибка
// дальше идёт как была — её показывает сам просмотрщик.
import { acquireMediaUrl as acquire } from "../domain/media/adapters/media-url.js";
import { isBlobGone } from "./signals/i18n.js";
import { markBlobGone } from "./signals/uploads.js";

export { mediaElementSrc } from "../domain/media/adapters/media-url.js";

export function acquireMediaUrl(ref, opts) {
	return acquire(ref, opts).catch((err) => {
		if (ref?.sourceKind === "node" && isBlobGone(err)) markBlobGone(ref.digest);
		throw err;
	});
}
