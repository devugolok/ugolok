import { sizeLabel } from "./size-label.js";

// Подпись этапа отправки вложений по снимку domain/uploads/upload-progress-model.js:
// «Подготовка… · 37%» (чтение/шифрование/хеш — сеть ещё не трогаем),
// «Отправка 4,2 / 11,5 МБ» (реальные байты в сеть), «Завершаю отправку…» (манифест).
// Без фазы (старые вызовы) — прежняя «Загружаю вложения · N%».
export function uploadStageLabel(t, { phase, fraction, doneBytes, totalBytes } = {}) {
	const percent = Math.min(99, Math.round((fraction ?? 0) * 100));
	if (phase === "preparing") return t("upload.progress.preparing", { percent });
	if (phase === "sending" && totalBytes > 0 && Number.isFinite(doneBytes)) {
		return t("upload.progress.sendingBytes", { done: sizeLabel(doneBytes), total: sizeLabel(totalBytes) });
	}
	if (phase === "finishing" || phase === "done") return t("upload.progress.finishing");
	return t("upload.progress.uploading", { percent });
}
