// Загрузка файлов с диска на экране «Файлы» (вынесено из screens/files/index.jsx, 2026-10-22):
// очередь (по 2 файла), честный прогресс по каждой строке, автоповтор при обрывах связи
// (domain/uploads/resilient-upload.js), отмена, запись в дерево и журнал загрузок, сводка ошибок.
import { useState, useRef } from "preact/hooks";
import { createUploadProgressModel } from "../../../domain/uploads/upload-progress-model.js";
import { uploadStageLabel } from "../../upload-stage-label.js";
import { privKeySig } from "../../signals/auth.js";
import { currentFolderId, createFileEntry } from "../../signals/files.js";
import { PreconditionError } from "../../../domain/files/ops.js";
import { putFilesStreaming } from "../../../domain/files/stream-upload.js";
import { recordBlobs } from "../../../domain/uploads/journal.js";
import { rememberLocalOriginal } from "../../../domain/files/local-originals.js";
import { uploadFileResilient } from "../../../domain/uploads/resilient-upload.js";
import { uploadWaitingLabel } from "./upload-progress-panel.jsx";
import { refreshFreed } from "../../signals/uploads.js";
import { putCachedManifest } from "../../../domain/files/store.js";
import { t, errorMessage as translateErrorMessage } from "../../signals/i18n.js";
import { uploadTarget } from "../../../domain/files/servers.js";

function errorMessage(result) {
	return result instanceof PreconditionError ? translateErrorMessage(result) : null;
}

// FILES-FIX-SPEC.md §5.1.2 — прогресс обязан отражать СЕТЬ, не только шифрование.
// Было: фиксированные 50/50 (шифрование/сеть). Теперь тот же честный счёт, что во
// вложениях (domain/uploads/upload-progress-model.js): вес фаз по замеренной
// скорости, доля только растёт, фаза подписана («Подготовка…» / «Отправка X / Y»).
// Своя модель на строку — у каждого файла свой прогресс, гонки нет по построению.
function fileProgressRow(model, p) {
	const snap = model.update(0, p);
	return { percent: Math.round(snap.fraction * 100), stage: uploadStageLabel(t, { phase: snap.phase, fraction: snap.fraction, doneBytes: snap.sentBytes, totalBytes: snap.totalBytes }) };
}

export function useFileUpload(ownerPubkey) {
	// Загрузка с диска (§7 TASK.md: "прогресс и отмена для загрузки —
	// хеширование нескольких гигабайт — десятки секунд; без индикатора это
	// выглядит как зависание"). Несколько файлов — ОЧЕРЕДЬ, последовательно
	// (не параллельно — не перегружать шифрование/сеть, прогресс остаётся
	// понятным как "файл N из M"). uploadAbortRef — ОДИН AbortController на
	// ТЕКУЩИЙ файл; отмена останавливает и его, и всю оставшуюся очередь
	// (не переходит к следующему файлу молча).
	const [uploadFiles, setUploadFiles] = useState(null); // [{name, percent, status: "active"|"done"|"error"}] | null — по одной записи на файл, индекс === позиция в исходном files[]
	const [uploadError, setUploadError] = useState("");
	const uploadAbortRef = useRef(null);

	// Очередь БЕЗ break (FILES-FIX-SPEC.md §7.3, TZ-FIX-FILES-MEDIA-STATIC.md
	// решение №4) — ошибка/отмена ОДНОГО файла раньше обрывала весь список
	// (`break` останавливал for). Теперь putFilesStreaming(concurrency:2) сам
	// шифрует+грузит несколько файлов параллельно (стадия шифрования job(i+1)
	// перекрывается с сетью job(i)); putFilesStreaming НЕ переписан (его
	// Promise.all по-прежнему падает на первой ошибке — см. комментарий в
	// stream-upload.js), поэтому успех/неуспех КАЖДОГО файла собирается через
	// onJobDone/onJobError, а не через резолв целиком (outer try/catch —
	// только чтобы не уронить остаток функции, реальная сводка ниже).
	async function handleFilesSelected(e) {
		const files = [...e.target.files];
		e.target.value = ""; // тот же файл повторно — иначе повторный выбор того же файла не даст onChange
		if (files.length === 0) return;
		setUploadError("");
		const controller = new AbortController();
		uploadAbortRef.current = controller;

		const succeeded = []; // {i, result}
		const failed = []; // {i, err}
		setUploadFiles(files.map((file) => ({ name: file.name, percent: 0, status: "active" })));

		function updateFileAt(i, patch) {
			setUploadFiles((prev) => {
				if (!prev) return prev;
				const next = [...prev];
				next[i] = { ...next[i], ...patch };
				return next;
			});
		}

		const jobs = files.map((file, i) => ({
			file,
			options: {
				name: file.name,
				mime: file.type || "application/octet-stream",
				serverUrl: uploadTarget(),
				privateKey: privKeySig.value,
				onProgress: ((model) => (p) => updateFileAt(i, fileProgressRow(model, p)))(createUploadProgressModel([file.size])),
			},
		}));

		// Promise.all внутри putFilesStreaming отклоняется на ПЕРВОЙ ошибке,
		// не дожидаясь остальных job'ов (стандартная семантика Promise.all) —
		// поэтому дожидаемся здесь не его, а собственного счётчика "все job'ы
		// СОБСТВЕННО отчитались" через onJobDone/onJobError. Иначе job B мог бы
		// всё ещё грузиться в фоне в момент, когда job A уже провалился и код
		// ниже начал бы обрабатывать succeeded/failed преждевременно — файл B
		// либо потерял бы свою запись в дереве, либо его ошибка осталась бы
		// незамеченной.
		let settledCount = 0;
		const allSettled = new Promise((resolve) => {
			function noteSettled() {
				settledCount += 1;
				if (settledCount === jobs.length) resolve();
			}
			putFilesStreaming(jobs, {
				concurrency: 2,
				signal: controller.signal,
				// Обрыв связи посреди загрузки — пауза и повтор сами (domain/uploads/resilient-upload.js),
				// в строке файла — «Нет связи — повтор через N с» / «Нет сети — продолжу, когда появится».
				runJob: (file, options, i) =>
					uploadFileResilient(file, options, {
						onState: (st) => {
							if (st.state === "waiting") updateFileAt(i, { stage: uploadWaitingLabel(st) });
							else if (st.state === "uploading" && st.retries > 0) updateFileAt(i, { stage: "" }); // повтор пошёл — надпись об ожидании снять
						},
					}),
				onJobDone: (i, result) => {
					// ТЗ-03: журнал загрузок (purpose files, цель — папка, куда грузим).
					recordBlobs(result.blobs, { purpose: "files", target: currentFolderId.value, name: files[i].name, server: uploadTarget() })
						.then(() => refreshFreed()) // дата загрузки нового файла — сразу в списке
						.catch(() => {});
					succeeded.push({ i, result });
					noteSettled();
					updateFileAt(i, { percent: 100, status: "done" });
				},
				onJobError: (i, err) => {
					failed.push({ i, err });
					noteSettled();
					updateFileAt(i, { status: "error" });
				},
			}).catch(() => {}); // ошибки уже собраны per-job через onJobError выше
		});
		await allSettled;

		succeeded.sort((a, b) => a.i - b.i);
		const entryErrors = []; // {i, message} — createFileEntry отклонил уже загруженный файл
		for (const { i, result } of succeeded) {
			const { manifest, manifestDigest, fileKey } = result;
			if (manifest) await putCachedManifest(ownerPubkey, manifestDigest, manifest);
			// Оригинал ещё на устройстве: если папка общая, копия для читателей зальётся прямо из него,
			// без скачивания файла обратно с сервера (domain/files/local-originals.js).
			rememberLocalOriginal(manifestDigest, files[i]);
			const entryResult = await createFileEntry(files[i].name, manifestDigest, fileKey, null, files[i].type || "application/octet-stream", { modifiedAt: files[i].lastModified });
			const message = errorMessage(entryResult);
			if (message) entryErrors.push({ i, message });
		}

		const uploadFailures = failed.filter(({ err }) => err.name !== "AbortError");
		if (uploadFailures.length > 0 || entryErrors.length > 0) {
			uploadFailures.sort((a, b) => a.i - b.i);
			entryErrors.sort((a, b) => a.i - b.i);
			const messages = [
				...uploadFailures.map(({ i, err }) => {
					const reason = translateErrorMessage(err);
					return reason ? t("files.uploadFailedReason", { name: files[i].name, reason }) : t("files.uploadFailedError", { name: files[i].name });
				}),
				...entryErrors.map(({ i, message }) => t("files.uploadEntryError", { name: files[i].name, message })),
			];
			setUploadError(messages.join(" "));
		}

		uploadAbortRef.current = null;
		setUploadFiles(null);
	}

	function cancelUpload() {
		uploadAbortRef.current?.abort();
	}

	return { uploadFiles, uploadError, setUploadError, handleFilesSelected, cancelUpload };
}
