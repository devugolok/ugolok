import { useState, useRef, useCallback } from "preact/hooks";

// Состояние прогресса отправки с вложениями (посты, правка, комментарии, чат канала):
// этап «uploading» — по реальным байтам из tray.uploadAll(..., { onBytes }), затем «publishing» —
// сохранение и публикация события (там байтов нет, полоса неопределённая).
// Раньше кнопка «Опубликовать» просто замирала на десятки секунд: человек не понимал, висит ли оно.
export function useUploadProgress() {
	const [state, setState] = useState(null); // { stage, phase, fraction, doneBytes, totalBytes, startedAt } | null
	const startedAtRef = useRef(null);

	const onBytes = useCallback((fraction, info = {}) => {
		// Скорость/остаток считаем от начала СЕТЕВОЙ фазы: подготовка (шифрование) байтов в
		// сеть не шлёт, и «0 КБ/с» за первые секунды только путал. Старые вызовы без фазы — как раньше.
		const networkStarted = info.phase ? info.phase === "sending" : fraction > 0;
		if (startedAtRef.current === null && networkStarted) startedAtRef.current = Date.now();
		setState({
			stage: "uploading",
			phase: info.phase ?? null,
			fraction,
			doneBytes: Number.isFinite(info.doneBytes) ? info.doneBytes : null,
			totalBytes: Number.isFinite(info.totalBytes) ? info.totalBytes : null,
			startedAt: startedAtRef.current,
		});
	}, []);

	const publishing = useCallback(() => setState((s) => ({ ...(s ?? {}), stage: "publishing", fraction: 1 })), []);

	const reset = useCallback(() => {
		startedAtRef.current = null;
		setState(null);
	}, []);

	return { state, onBytes, publishing, reset };
}
