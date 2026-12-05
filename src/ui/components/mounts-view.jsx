// Полученная общая папка (раздел «Общие» → «Мне») экрана «Файлы»: содержимое одной доли.
// Доля — read-only: файлы можно смотреть (картинки/видео/аудио — в оверлее, документы — в карточке),
// фильтровать по типу, скачать расшифрованную копию на устройство и сохранить к себе.
// Ключ файла берётся из гранта (resolveMountFileKey), mime — из манифеста (в узле доли его нет),
// манифесты подтягиваются лениво и кэшируются.
import { useState, useEffect } from "preact/hooks";
import { mountProjections } from "../signals/mounts.js";
import { entryAddedAt } from "../file-dates.js";
import { formatFileDate } from "../format-until.js";
import { currentUser, dbKeySig } from "../signals/auth.js";
import { extendMediaPlaylist, openMedia } from "../signals/media.js";
import { setMediaOrigin } from "../signals/media-origin.js";
import { getManifest } from "../../domain/files/content.js";
import { getCachedManifest, listMountFileMeta, putCachedManifest } from "../../domain/files/store.js";
import { resolveMountFileKey } from "../../domain/files/mount.js";
import { ROOT_ID, TRASH_ID, LOST_FOUND_ID } from "../../domain/files/tree.js";
import { sortEntries } from "../../domain/files/sort.js";
import { filterByClass } from "../../domain/files/filter.js";
import { buildVisibleMediaPlaylist } from "../../domain/files/visible-media.js";
import { fileExtLabel, liveChildCount } from "../../domain/files/file-meta.js";
import { classOf } from "../../domain/media/media-ref.js";
import { resolveReadServers, uploadTarget } from "../../domain/files/servers.js";
import { formatFileSize } from "./attachment-view.jsx";
import FileThumbnail from "./file-thumbnail.jsx";
import FileTableHead from "./file-table-head.jsx";
import { useManifestInfo } from "../hooks/use-manifest-info.js";
import FileInfoDialog from "./file-info-dialog.jsx";
import MediaSlices from "./media/media-slices.jsx";
import IconFolder from "../icons/folder.jsx";
import IconCopy from "../icons/copy.jsx";
import IconDownload from "../icons/download.jsx";
import { downloadMediaRef } from "../download-media.js";
import { t, tPlural, errorMessage, currentLocale } from "../signals/i18n.js";


function MountFolder({ openMountId, mountFolderId, setMountFolderId, closeMountView, handleSaveToOwn, saveProgress }) {
	const ownerPubkey = currentUser.value.id;
	const [typeFilter, setTypeFilter] = useState("all");
	const [docInfo, setDocInfo] = useState(null);
	const [error, setError] = useState("");
	const [downloadingId, setDownloadingId] = useState(null);
	const [sortKey, setSortKey] = useState("name");
	const [sortDir, setSortDir] = useState("asc");
	const R = mountProjections.value.get(openMountId);

	// Mount.state — createInitialState() СОЗДАЁТ $trash/$lost+found: это технические узлы получателя,
	// владелец доли их не наполняет; показывать их бессмысленно.
	const rawEntries = R
		? (R.children.get(mountFolderId) ?? []).filter((id) => id !== TRASH_ID && id !== LOST_FOUND_ID).map((id) => ({ id, ...R.nodes.get(id) }))
		: [];
	// Подсказка blossom из снимка доли. Пока меты нет — свой сервер и запасные (старые доли без адреса).
	const [serversByNode, setServersByNode] = useState({});
	const fileIds = rawEntries
		.filter((e) => e.kind === "file")
		.map((e) => e.id)
		.join("|");
	useEffect(() => {
		let cancelled = false;
		listMountFileMeta(ownerPubkey, openMountId)
			.then((rows) => {
				if (cancelled) return;
				const map = {};
				for (const row of rows) map[row.id] = resolveReadServers(row.servers, uploadTarget());
				setServersByNode(map);
			})
			.catch(() => {
				if (!cancelled) setServersByNode({});
			});
		return () => {
			cancelled = true;
		};
	}, [ownerPubkey, openMountId, fileIds]);
	function readServersFor(node) {
		return serversByNode[node.id] ?? resolveReadServers(undefined, uploadTarget());
	}
	// В долях (обычно небольших) манифесты всех файлов папки нужны сразу: и mime для фильтра, и размер для сортировки.
	const info = useManifestInfo(
		ownerPubkey,
		rawEntries.filter((e) => e.kind === "file").map((e) => ({ ...e, serverUrl: readServersFor(e) })),
		uploadTarget(),
	);
	const entriesAll = rawEntries.map((e) => (e.kind === "file" ? { ...e, mime: e.mime ?? info[e.id]?.mime ?? null, size: info[e.id]?.size ?? 0 } : e));
	const entries = sortEntries(filterByClass(entriesAll, typeFilter), sortKey, sortDir); // у узлов доли addedAt — от владельца

	function changeSort(key) {
		if (key === sortKey) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
		else {
			setSortKey(key);
			setSortDir("asc");
		}
	}

	useEffect(() => setTypeFilter("all"), [openMountId, mountFolderId]);

	if (!R) return null;

	const counts = { all: entriesAll.length, audio: 0, video: 0, image: 0, other: 0 };
	for (const e of entriesAll) {
		if (e.kind === "file" && e.mime) counts[classOf(e.mime)] += 1;
	}

	async function resolveRef(node) {
		const key = await resolveMountFileKey(ownerPubkey, dbKeySig.value, openMountId, node.id);
		if (!key) return null;
		const serverUrl = readServersFor(node);
		let manifest = await getCachedManifest(ownerPubkey, node.blob);
		if (!manifest) {
			manifest = await getManifest(node.blob, { serverUrl });
			await putCachedManifest(ownerPubkey, node.blob, manifest);
		}
		const servers = manifest.servers ?? serverUrl;
		return { digest: node.blob, key, mime: manifest.mime, name: manifest.name || node.displayName, size: manifest.size, servers, sourceKind: "node", sourceMeta: { nodeId: node.id, mountId: openMountId } };
	}

	async function openEntry(entry, event) {
		setError("");
		if (entry.kind === "dir") {
			setMountFolderId(entry.id);
			return;
		}
		try {
			// Mime в строке появляется позже миниатюры. Пока его нет, класс «other»
			// открывал карточку документа вместо просмотрщика — тап по картинке
			// выглядел как «не открывается». Сначала манифест, потом класс.
			const mediaRef = await resolveRef(entry);
			if (!mediaRef) {
				setError(t("chat.window.fileKeyNotFoundError"));
				return;
			}
			const mime = mediaRef.mime || entry.mime || "";
			const cls = mime ? classOf(mime) : "other";
			if (cls === "audio" || cls === "video" || cls === "image") {
				const known = entries.map((item) => (item.id === entry.id ? { ...item, mime } : item));
				const { items } = buildVisibleMediaPlaylist(known, entry.id);
				if (items.length === 0) {
					setDocInfo({ entry, mediaRef });
					return;
				}
				// Сначала сам файл. Ждать ключ и манифест каждого соседа
				// в папке — это и было «видео в модалке долго грузится и
				// играет только со второго открытия»: жест успевал протухнуть,
				// а первый play() срывался.
				if (event?.currentTarget) setMediaOrigin(event.currentTarget.getBoundingClientRect());
				openMedia({ refs: [mediaRef], position: 0 });
				// Текущий файл остаётся первым: смена индекса перемонтировала бы
				// картинку (key = position) и роняла бы уже пошедшую загрузку.
				const refs = [mediaRef];
				for (const node of items) {
					if (node.id === entry.id) continue;
					try {
						const ref = await resolveRef(node);
						if (ref) refs.push(ref);
					} catch {
						// Сосед без манифеста не закрывает уже открытый файл.
					}
				}
				extendMediaPlaylist(refs);
				return;
			}
			setDocInfo({ entry, mediaRef });
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	async function handleDownload(entry) {
		if (downloadingId) return;
		setDownloadingId(entry.id);
		setError("");
		try {
			const mediaRef = await resolveRef(entry);
			if (!mediaRef) {
				setError(t("chat.window.fileKeyNotFoundError"));
				return;
			}
			await downloadMediaRef(mediaRef);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setDownloadingId(null);
		}
	}

	return (
		// Серия правок 5 — у .stack без --gap зазор 0: фильтр типов слипался
		// с таблицей. Тот же зазор, что у своих файлов (files.jsx).
		<div class="stack" style={{ "--gap": "var(--space-s)" }}>
			<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
				{mountFolderId !== ROOT_ID && (
					<button type="button" class="btn btn--secondary" onClick={() => setMountFolderId(ROOT_ID)}>
						{t("files.mountRootButton")}
					</button>
				)}
			</div>
			<MediaSlices counts={counts} active={typeFilter} onSelect={setTypeFilter} />
			{saveProgress && <p role="status">{t("files.savingProgress", { done: saveProgress.filesDone, total: saveProgress.filesTotal })}</p>}
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			{entries.length === 0 ? (
				<p style={{ color: "var(--muted)" }}>{typeFilter !== "all" ? t("files.typeEmpty") : t("files.folderEmpty")}</p>
			) : (
				<table class="file-table file-table--mount">
					<FileTableHead sortKey={sortKey} sortDir={sortDir} onSort={changeSort} showAccess={false} />
					<tbody>
						{entries.map((entry) => (
							<tr key={entry.id} class="file-row">
								<td class="file-table__icon">
									<button type="button" class="file-row-open" aria-label={`${t("files.openButton")}: ${entry.displayName}`} onClick={(e) => openEntry(entry, e)}>
										{entry.kind === "dir" ? (
											<IconFolder aria-hidden="true" class="icon file-row-icon" />
										) : (
											<FileThumbnail
												entry={entry}
												ownerPubkey={ownerPubkey}
												serverUrl={readServersFor(entry)}
												resolveKey={() => resolveMountFileKey(ownerPubkey, dbKeySig.value, openMountId, entry.id)}
												onManifest={() => {}}
											/>
										)}
									</button>
								</td>
								<td class="file-cell-save">
									<button type="button" class="file-row-name" title={entry.displayName} onClick={(e) => openEntry(entry, e)}>
										{entry.displayName}
									</button>
									<div class="file-row-save">
										<button
											type="button"
											class="btn btn--secondary"
											onClick={() => handleSaveToOwn(openMountId, entry.id)}
											disabled={!!saveProgress}
											aria-label={t("files.saveToOwnButton")}
											title={t("files.saveToOwnButton")}
										>
											<IconCopy /> <span class="file-row-save__label">{t("files.saveToOwnButton")}</span>
										</button>
										{entry.kind === "file" && (
											<button
												type="button"
												class="btn btn--secondary"
												onClick={() => handleDownload(entry)}
												disabled={downloadingId === entry.id}
												aria-busy={downloadingId === entry.id ? "true" : undefined}
												aria-label={downloadingId === entry.id ? t("attachment.downloading") : t("attachment.download")}
												title={downloadingId === entry.id ? t("attachment.downloading") : t("attachment.download")}
											>
												<IconDownload /> <span class="file-row-save__label">{downloadingId === entry.id ? t("attachment.downloading") : t("attachment.download")}</span>
											</button>
										)}
									</div>
								</td>
								<td class="file-table__type">
									<small class="file-row-status">{entry.kind === "dir" ? t("files.kindFolder") : fileExtLabel(entry.displayName)}</small>
								</td>
								<td class="file-table__size">
									{entry.kind === "file" && info[entry.id]?.gone ? (
										<small class="file-row-status" title={t("files.freedFromServer")} style={{ color: "var(--warn-ink, var(--muted))" }}>
											{t("files.freedFromServer")}
										</small>
									) : (
										<small class="file-row-status">
											{entry.kind === "dir" ? tPlural("files.objectCount", liveChildCount(R.children, entry.id)) : info[entry.id]?.size != null ? formatFileSize(info[entry.id].size) : ""}
										</small>
									)}
								</td>
								<td class="file-table__size file-table__date">
									<small class="file-row-status">{entryAddedAt(entry) !== null ? formatFileDate(entryAddedAt(entry), currentLocale.value) : ""}</small>
								</td>
								<td class="file-table__actions" />
							</tr>
						))}
					</tbody>
				</table>
			)}
			{docInfo && <FileInfoDialog entry={docInfo.entry} mediaRef={docInfo.mediaRef} onClose={() => setDocInfo(null)} />}
		</div>
	);
}

// Содержимое одной полученной доли. Список долей — вкладка «Мне» раздела «Общие» (shared-hub.jsx).
export default function MountsView(props) {
	if (props.openMountId === null) return null;
	return <MountFolder {...props} />;
}
