import { useEffect, useState } from "preact/hooks";
import { acquireMediaUrl, mediaElementSrc } from "../../domain/media/adapters/media-url.js";
import { formatFileSize } from "./attachment-view.jsx";
import { t, errorMessage, isBlobGone, currentLocale } from "../signals/i18n.js";
import { markBlobGone, uploadedAtByHash } from "../signals/uploads.js";
import { formatFullDate } from "../format-until.js";
import { entryAddedAt, entryModifiedAt } from "../file-dates.js";
import FileKindIcon, { fileIconModifier } from "./file-kind-icon.jsx";
import IconCross from "../icons/cross.jsx";
import IconDownload from "../icons/download.jsx";
import { downloadMediaRef } from "../download-media.js";
import { uploadTarget } from "../../domain/files/servers.js";


function typeLabel(mime) {
	if (mime === "application/pdf") return t("files.kindPdf");
	if (
		mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
		mime === "application/vnd.ms-excel"
	)
		return t("files.kindSheet");
	if (
		mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
		mime === "application/msword"
	)
		return t("files.kindDocument");
	return mime || t("files.kindDocument");
}

// Маленькая модалка сведений о документе (FILES-REDESIGN §3.7). Не медиа-оверлей.
export default function FileInfoDialog({ entry, mediaRef, onClose }) {
	const [src, setSrc] = useState(null);
	const [error, setError] = useState("");
	const [downloading, setDownloading] = useState(false);

	async function handleDownload() {
		if (downloading || !mediaRef) return;
		setDownloading(true);
		setError("");
		try {
			await downloadMediaRef(mediaRef);
		} catch (err) {
			if (isBlobGone(err) && entry?.blob) {
				markBlobGone(entry.blob);
				setError(t("files.goneHidden", { name: entry.displayName || mediaRef?.name || "" }));
			} else setError(errorMessage(err));
		} finally {
			setDownloading(false);
		}
	}

	useEffect(() => {
		function onKey(e) {
			if (e.key === "Escape") onClose();
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	useEffect(() => {
		if (!mediaRef) return;
		let cancelled = false;
		setSrc(null);
		setError("");
		acquireMediaUrl(mediaRef, { serverUrl: uploadTarget() })
			.then((handle) => {
				if (!cancelled) setSrc(mediaElementSrc(handle));
			})
			.catch((err) => {
				if (cancelled) return;
				// Байтов на сервере нет — файл убирается из «Файлов» (markBlobGone).
				if (isBlobGone(err) && entry?.blob) {
					markBlobGone(entry.blob);
					setError(t("files.goneHidden", { name: entry.displayName || mediaRef?.name || "" }));
				} else setError(errorMessage(err));
			});
		return () => {
			cancelled = true;
		};
	}, [mediaRef?.digest]);

	const name = entry?.displayName || mediaRef?.name || "";
	const mime = entry?.mime || mediaRef?.mime;
	const size = mediaRef?.size;
	// «Добавлен» — когда попал в Уголок; «Изменён (оригинал)» — File.lastModified при загрузке.
	const addedMs = entryAddedAt(entry, uploadedAtByHash.value);
	const modifiedMs = entryModifiedAt(entry);
	const addedAt = addedMs !== null ? formatFullDate(addedMs, currentLocale.value) : "";
	const modifiedAt = modifiedMs !== null ? formatFullDate(modifiedMs, currentLocale.value) : "";

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label={t("files.fileInfoTitle")}
			onClick={onClose}
			class="modal-backdrop"
		>
			<div onClick={(e) => e.stopPropagation()} class="modal-card">
				<div class="row" style={{ "--align": "center", "--gap": "var(--space-s)" }}>
					<h2 class="grow">{t("files.fileInfoTitle")}</h2>
					<button type="button" class="icon-btn" onClick={onClose} aria-label={t("files.fileInfoCloseAria")}>
						<IconCross />
					</button>
				</div>
				<div class="row" style={{ "--align": "center", "--gap": "var(--space-s)" }}>
					<FileKindIcon mime={mime} class={`file-row-icon file-row-icon--${fileIconModifier(mime)}`} />
					<div class="stack grow" style={{ "--gap": "var(--space-3xs)" }}>
						<div>{name}</div>
						<small class="file-row-status">
							{typeLabel(mime)}
							{size != null ? ` · ${formatFileSize(size)}` : ""}
						</small>
						{addedAt && <small class="file-row-status">{t("files.addedAt", { date: addedAt })}</small>}
						{modifiedAt && <small class="file-row-status">{t("files.modifiedOriginalAt", { date: modifiedAt })}</small>}
					</div>
				</div>
				{error && (
					<p role="alert" style={{ color: "var(--bad)" }}>
						{error}
					</p>
				)}
				{src ? (
					<button type="button" class="btn btn--secondary" onClick={handleDownload} disabled={downloading} aria-busy={downloading ? "true" : undefined}>
						<IconDownload aria-hidden="true" /> {downloading ? t("attachment.downloading") : t("attachment.download")}
					</button>
				) : (
					!error && <p>{t("common.loading")}</p>
				)}
			</div>
		</div>
	);
}
