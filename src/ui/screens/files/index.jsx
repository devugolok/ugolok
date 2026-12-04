import { useState, useEffect, useRef, useId } from "preact/hooks";
import { useFitSteps } from "../../hooks/use-fit-steps.js";
import { MODE_BAR_STEPS } from "../../components/media/attachment-slices.jsx";
import Screen from "../../components/screen.jsx";
import ActionsMenu from "../../components/actions-menu.jsx";
import IconFolder from "../../icons/folder.jsx";
import IconFolderPlus from "../../icons/folder-plus.jsx";
import IconPencil from "../../icons/pencil.jsx";
import IconTrash from "../../icons/trash.jsx";
import IconCopy from "../../icons/copy.jsx";
import IconChevronRight from "../../icons/chevron-right.jsx";
import IconCheck from "../../icons/check.jsx";
import IconCross from "../../icons/cross.jsx";
import IconUpload from "../../icons/upload.jsx";
import IconViewList from "../../icons/view-list.jsx";
import IconSquaresFour from "../../icons/squares-four.jsx";
import IconMusicNote from "../../icons/music-note.jsx";
import IconVideoCamera from "../../icons/video-camera.jsx";
import IconImage from "../../icons/image-icon.jsx";
import IconFileText from "../../icons/file-text.jsx";
import IconPlayerPlay from "../../icons/player-play.jsx";
import { currentUser, privKeySig } from "../../signals/auth.js";
import { publish } from "../../signals/transport.js";
import {
	initFiles,
	currentFolderId,
	currentEntries,
	breadcrumbPath,
	clipboard,
	clipboardHasContent,
	canUndo,
	createFolder,
	backfillMime,
	renameNode,
	removeNode,
	purgeNode,
	moveNode,
	copySelection,
	cutSelection,
	pasteHere,
	cancelSelection,
	undo,
	openFolder,
	getFileKeyFor,
	treeState,
	projected,
} from "../../signals/files.js";
import { sharedNodeIds, shareGrantees, initShares } from "../../signals/shares.js";
import SharedHub, { SharedTabs, SharedFolderIcon } from "../../components/shared-hub.jsx";
import { granteeNames, unseenMountCount, mountForNode, loadSeenMounts, saveSeenMounts } from "../../shared-hub-model.js";
import { mountListLabel } from "../../mount-label.js";
import { activeMounts, ensureMountProjection, saveMountedItemToOwn, unmountShare } from "../../signals/mounts.js";
import { profiles } from "../../signals/contacts.js";
import { dbKeySig } from "../../signals/auth.js";
import { ROOT_ID, TRASH_ID } from "../../../domain/files/tree.js";
import { sortEntries } from "../../../domain/files/sort.js";
import { filterEntries, filterByClass } from "../../../domain/files/filter.js";
import { layoutFor } from "../../../domain/files/view-layout.js";
import { buildVisibleMediaPlaylist } from "../../../domain/files/visible-media.js";
import { classOf } from "../../../domain/media/media-ref.js";
import { PreconditionError } from "../../../domain/files/ops.js";
import { getManifest } from "../../../domain/files/content.js";
import { sweepStaleChunks } from "../../../domain/files/stream-upload.js";

import ShareSendingStatus from "./share-sending-status.jsx";
import UploadProgressPanel from "./upload-progress-panel.jsx";
import { useFileUpload } from "./use-file-upload.js";
import { filesShortcut } from "./files-shortcuts.js";
import { useFileDrag } from "./use-file-drag.js";
import { freedDigests, markBlobGone, uploadedAtByHash } from "../../signals/uploads.js";
import { withResolvedAddedAt } from "../../file-dates.js";
import { downloadMediaRef } from "../../download-media.js";
import IconDownload from "../../icons/download.jsx";
import MediaSlices from "../../components/media/media-slices.jsx";
import FileInfoDialog from "../../components/file-info-dialog.jsx";
import FileThumbnail from "../../components/file-thumbnail.jsx";
import FileTableHead from "../../components/file-table-head.jsx";
import { useManifestInfo } from "../../hooks/use-manifest-info.js";
import MountsView from "../../components/mounts-view.jsx";
import { formatFileSize } from "../../components/attachment-view.jsx";
import { fileExtLabel } from "../../../domain/files/file-meta.js";
import IconRestore from "../../icons/restore.jsx";
import IconScissors from "../../icons/scissors.jsx";

import { getCachedManifest, getMountFileMeta, putCachedManifest } from "../../../domain/files/store.js";
import IconMagnifyingGlass from "../../icons/magnifying-glass.jsx";
import IconPeople from "../../icons/people.jsx";
import { useVirtualWindow } from "../../hooks/use-virtual-window.js";
import { openMedia } from "../../signals/media.js";
import { setMediaOrigin } from "../../signals/media-origin.js";
import { t, tPlural, errorMessage as translateErrorMessage, isBlobGone } from "../../signals/i18n.js";
import { resolveReadServers, uploadTarget } from "../../../domain/files/servers.js";
import { FileSizeCell, fileDateLabel, FileMetaLabel, ShareCaption } from "./file-labels.jsx";
import { useShareFlow } from "./use-share-flow.js";
import ShareFlowDialogs from "./share-flow-dialogs.jsx";
import { SendFileHost, SendFileMenuButton } from "./send-file-dialog.jsx";
import { sendMenuOffer } from "../../../domain/files/send-file.js";
import { referenceStoredFile } from "../../../domain/messaging/attachments.js";
import { validateAttachment } from "../../../domain/files/attachment-validation.js";

const FILTER_DEBOUNCE_MS = 150; // ALGO.MD §13 — "дебаунс в 100-150 мс"
const ROW_HEIGHT_PX = 72; // = --file-row-height в styles/screens/files.css, держать в синхроне

const TYPE_MODE = {
	image: { labelKey: "files.typeImages", Icon: IconImage, playKey: "files.watch" },
	video: { labelKey: "files.typeVideo", Icon: IconVideoCamera, playKey: "files.watchSequential" },
	audio: { labelKey: "files.typeAudio", Icon: IconMusicNote, playKey: "files.playSequential" },
	other: { labelKey: "files.typeDocs", Icon: IconFileText, playKey: null },
};

function errorMessage(result) {
	return result instanceof PreconditionError ? translateErrorMessage(result) : null;
}


// Пока БЕЗ виртуализации (задача 3.2) и миниатюр (3.8) — вторая волна
// добавила фильтр (3.7). Файлы (в отличие от папок) показывают общую
// иконку — размер/mime живут в манифесте (content.js), не в самом узле
// дерева; подгрузка манифеста по каждой строке — из той же серии, что
// миниатюры, следующим шагом (3.8), не задача этого прохода.
// Плитки «Файлов» крупнее строк списка: миниатюра 200px на плитке в ~180 CSS-px при
// плотности экрана 2 выглядела зернистой — для плитки строим кадр покрупнее.
const TILE_THUMBNAIL_SIZE = 520;

export default function Files() {
	const ownerPubkey = currentUser.value.id;
	const modeBarRef = useFitSteps(MODE_BAR_STEPS);
	const [ready, setReady] = useState(false);
	const [selected, setSelected] = useState(() => new Set());
	const [newFolderOpen, setNewFolderOpen] = useState(false);
	const [newFolderName, setNewFolderName] = useState("");
	const [renamingId, setRenamingId] = useState(null);
	const [renameValue, setRenameValue] = useState("");
	const [error, setError] = useState("");
	const [searchInput, setSearchInput] = useState("");
	const [debouncedQuery, setDebouncedQuery] = useState("");
	const containerRef = useRef(null);

	// 6.7 (сужение MVP, CONTRACTS.md) — "Полученные доли" ОТДЕЛЬНЫЙ раздел,
	// своя локальная навигация (mountFolderId), не смешивается с основным
	// деревом/буфером обмена/undo (read-only с точки зрения UI — share() в
	// v0.1 производит только read-гранты).
	// Вариант Б: «Общие» — один раздел за кнопкой в шапке, две вкладки: «Мне» (полученные) и «Я делюсь».
	const [view, setView] = useState("own"); // "own" | "shared"
	const [sharedTab, setSharedTab] = useState("me"); // "me" | "mine"
	const sharedTabsId = useId();
	const [seenMounts, setSeenMounts] = useState(() => loadSeenMounts(ownerPubkey));
	const share = useShareFlow(ownerPubkey);
	const { openShareDialog, openAccessPanel } = share;
	const [downloadingId, setDownloadingId] = useState(null);
	const [sendTarget, setSendTarget] = useState(null);
	const openingSend = useRef(false);
	const [openMountId, setOpenMountId] = useState(null);
	const [mountFolderId, setMountFolderId] = useState(ROOT_ID);
	const [saveProgress, setSaveProgress] = useState(null); // {filesDone, filesTotal} | null

	// Загрузка файлов с диска — хук use-file-upload.js (очередь, прогресс, автоповтор, отмена).
	const { uploadFiles, uploadError, setUploadError, handleFilesSelected, cancelUpload } = useFileUpload(ownerPubkey);
	const [mediaButtonsBusy, setMediaButtonsBusy] = useState(false);
	const [typeFilter, setTypeFilter] = useState("all");
	const [sortKey, setSortKey] = useState("name"); // name | type | size
	const [sortDir, setSortDir] = useState("asc");
	const [viewOverride, setViewOverride] = useState({});
	const [docInfo, setDocInfo] = useState(null); // {entry, mediaRef} | null
	const fileInputRef = useRef(null);

	// Перетаскивание строк в папки — хук use-file-drag.js.
	const { dragOverId, handleRowDragStart, handleRowDragEnd, handleFolderDragOver, handleFolderDragLeave, handleFolderDrop } = useFileDrag({ selected, setSelected, setError });

	useEffect(() => {
		// Брошенная заливка (вкладку закрыли посреди файла) оставляет куски без манифеста.
		sweepStaleChunks({ privateKey: privKeySig.value }).catch(() => {});
		Promise.all([initFiles(ownerPubkey, privKeySig.value, publish), initShares(ownerPubkey)]).then(() => setReady(true));
	}, [ownerPubkey]);

	function triggerFileUpload() {
		fileInputRef.current?.click();
	}


	async function openMountView(mountId) {
		await ensureMountProjection(ownerPubkey, mountId);
		setView("shared");
		setSharedTab("me");
		setOpenMountId(mountId);
		setMountFolderId(ROOT_ID);
	}

	// Бейдж «Общие» — полученные папки, которых пользователь ещё не видел во вкладке «Мне».
	useEffect(() => {
		if (view === "shared" && sharedTab === "me") setSeenMounts(saveSeenMounts(ownerPubkey, activeMounts.value));
	}, [view, sharedTab, activeMounts.value, ownerPubkey]);
	const unseenShared = unseenMountCount(activeMounts.value, seenMounts);

	async function handleSaveToOwn(mountId, nodeId) {
		setSaveProgress({ filesDone: 0, filesTotal: 1 });
		try {
			await saveMountedItemToOwn(ownerPubkey, dbKeySig.value, mountId, nodeId, currentFolderId.value, {
				serverUrl: uploadTarget(),
				privateKey: privKeySig.value,
				readServersFor: async (id) => resolveReadServers((await getMountFileMeta(ownerPubkey, mountId, id))?.servers, uploadTarget()),
				onProgress: (p) => setSaveProgress(p),
			});
		} finally {
			setSaveProgress(null);
		}
	}

	async function handleUnmountShare(mountId) {
		if (!window.confirm(t("files.unmountConfirm"))) return;
		await unmountShare(ownerPubkey, dbKeySig.value, mountId);
		if (openMountId === mountId) setOpenMountId(null);
	}

	// Дебаунс — по прецеденту chat.jsx (черновики): таймер, отменяется при
	// следующем нажатии/размонтировании. ALGO.MD §13: линейный скан — Θ(n)
	// на нажатие, при n=10⁴ порядка миллисекунды, строить индекс незачем;
	// дебаунс нужен, только чтобы не пересчитывать список на КАЖДЫЙ символ.
	useEffect(() => {
		const timer = setTimeout(() => setDebouncedQuery(searchInput), FILTER_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [searchInput]);

	// Смена папки — фильтр предыдущей папки не должен молча продолжать
	// действовать в новой (пользователь его не видит, но список пуст без
	// объяснения — читалось бы как баг).
	useEffect(() => {
		setSearchInput("");
		setDebouncedQuery("");
	}, [currentFolderId.value]);

	const layout = layoutFor(typeFilter, viewOverride);
	// Файлы, байтов которых на сервере больше нет («освобождены»), не
	// показываются: открыть их нельзя, а пометка в списке только мешала.
	const folderEntries = currentEntries.value.filter((e) => !(e.kind === "file" && e.blob && freedDigests.value.has(e.blob)));
	const baseEntries = filterEntries(filterByClass(folderEntries, typeFilter), debouncedQuery);
	// Порядок без размеров (по имени/типу) — дёшево; по размеру нужны манифесты ВСЕХ файлов папки.
	const sortedNoSize = sortEntries(sortKey === "added" ? withResolvedAddedAt(baseEntries, uploadedAtByHash.value) : baseEntries, sortKey === "size" ? "name" : sortKey, sortDir);
	const path = breadcrumbPath.value;
	const inTrash = currentFolderId.value === TRASH_ID;
	const classArr = treeState.value.classCount.get(currentFolderId.value);
	const typeCounts = {
		all: folderEntries.length,
		audio: classArr?.[0] ?? 0,
		video: classArr?.[1] ?? 0,
		image: classArr?.[2] ?? 0,
		other: classArr?.[3] ?? 0,
	};

	// Виртуализация (задача 3.2 TASK.md): "папка на 10⁴ элементов не
	// рендерится целиком". Рендерятся только entries[start:end] — окно
	// строк, видимое (+overscan) в единственной скролл-зоне экрана.
	const { anchorRef, start: windowStart, end: windowEnd } = useVirtualWindow({
		count: baseEntries.length,
		rowHeight: ROW_HEIGHT_PX,
	});
	// Размеры/типы из манифестов: видимому окну — всегда, целой папке — только при сортировке по размеру.
	const manifestInfo = useManifestInfo(
		ownerPubkey,
		(sortKey === "size" ? baseEntries : sortedNoSize.slice(windowStart, windowEnd)).filter((e) => e.kind === "file"),
		uploadTarget(),
	);
	const entries =
		sortKey === "size" ? sortEntries(baseEntries.map((e) => (e.kind === "file" ? { ...e, size: manifestInfo[e.id]?.size ?? 0 } : e)), "size", sortDir) : sortedNoSize;
	const visibleEntries = entries.slice(windowStart, windowEnd);

	function changeSort(key) {
		if (key === sortKey) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
		else {
			setSortKey(key);
			setSortDir("asc");
		}
	}

	function toggleSelect(id) {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}

	async function handleCreateFolder(e) {
		e.preventDefault();
		const name = newFolderName.trim();
		if (!name) return;
		const result = await createFolder(name);
		const message = errorMessage(result);
		if (message) {
			setError(message);
			return;
		}
		setError("");
		setNewFolderName("");
		setNewFolderOpen(false);
	}

	function startRename(entry) {
		setRenamingId(entry.id);
		setRenameValue(entry.displayName);
		setError("");
	}

	async function submitRename(e) {
		e.preventDefault();
		const name = renameValue.trim();
		if (!name) return;
		const result = await renameNode(renamingId, name);
		const message = errorMessage(result);
		if (message) {
			setError(message);
			return;
		}
		setError("");
		setRenamingId(null);
	}

	async function resolveMediaRef(node) {
		let manifest = await getCachedManifest(ownerPubkey, node.blob);
		if (!manifest) {
			manifest = await getManifest(node.blob, { serverUrl: uploadTarget() });
			await putCachedManifest(ownerPubkey, node.blob, manifest);
		}
		if (node.mime == null) backfillMime(node.id, manifest.mime).catch(() => {});
		const fileKey = await getFileKeyFor(node.blob);
		if (!fileKey) return null;
		return {
			digest: node.blob,
			key: fileKey,
			mime: manifest.mime,
			name: manifest.name,
			size: manifest.size,
			sourceKind: "node",
			sourceMeta: { nodeId: node.id },
		};
	}

	async function openVisibleMedia(clickedId) {
		const { items, position } = buildVisibleMediaPlaylist(entries, clickedId);
		if (items.length === 0) return;
		setMediaButtonsBusy(true);
		setError("");
		try {
			const refs = [];
			for (const node of items) {
				const ref = await resolveMediaRef(node);
				if (!ref) {
					setError(t("chat.window.fileKeyNotFoundError"));
					return;
				}
				refs.push(ref);
			}
			openMedia({ refs, position });
		} catch (err) {
			setError(translateErrorMessage(err));
		} finally {
			setMediaButtonsBusy(false);
		}
	}

	async function openEntry(entry) {
		// Папка-ссылка на полученную долю (её создаёт mount() в корне) сама пуста — открываем саму долю.
		if (entry.kind === "dir" && mountForNode(activeMounts.value, entry.id)) {
			await openMountView(entry.id);
			return;
		}
		if (entry.kind === "dir") {
			openFolder(entry.id);
			setSelected(new Set());
			return;
		}
		if (entry.blob && freedDigests.value.has(entry.blob)) {
			setError(t("files.freedOpenHint", { name: entry.displayName }));
			return;
		}
		const cls = entry.mime ? classOf(entry.mime) : "other";
		if (cls === "audio" || cls === "video" || cls === "image") {
			await openVisibleMedia(entry.id);
			return;
		}
		try {
			const mediaRef = await resolveMediaRef(entry);
			if (!mediaRef) {
				setError(t("chat.window.fileKeyNotFoundError"));
				return;
			}
			setDocInfo({ entry, mediaRef });
		} catch (err) {
			setError(translateErrorMessage(err));
		}
	}

	function clearTypeFilter() {
		setTypeFilter("all");
	}

	function setLayoutForType(next) {
		if (typeFilter === "all") return;
		setViewOverride((prev) => ({ ...prev, [typeFilter]: next }));
	}

	async function downloadEntry(entry) {
		if (downloadingId || entry.kind !== "file") return;
		setDownloadingId(entry.id);
		setError("");
		try {
			const mediaRef = await resolveMediaRef(entry);
			if (!mediaRef) {
				setError(t("chat.window.fileKeyNotFoundError"));
				return;
			}
			await downloadMediaRef(mediaRef);
		} catch (err) {
			if (isBlobGone(err) && entry.blob) {
				markBlobGone(entry.blob);
				setError(t("files.goneHidden", { name: entry.displayName }));
			} else setError(translateErrorMessage(err));
		} finally {
			setDownloadingId(null);
		}
	}

	// Меню строки шлёт этот файл, не всё выделение. Нет ключа — та же ошибка, что в чате, окно не открываем.
	async function openSend(entry) {
		const offer = sendMenuOffer({
			kind: entry.kind,
			inTrash,
			freed: Boolean(entry.blob && freedDigests.value.has(entry.blob)),
		});
		if (!offer.show || offer.disabled || openingSend.current) return;
		openingSend.current = true;
		setError("");
		try {
			const mediaRef = await resolveMediaRef(entry);
			if (!mediaRef) {
				setError(t("chat.window.fileKeyNotFoundError"));
				return;
			}
			try {
				validateAttachment({ mime: mediaRef.mime, size: mediaRef.size });
			} catch (err) {
				setError(translateErrorMessage(err));
				return;
			}
			const descriptor = referenceStoredFile(mediaRef.digest, mediaRef.key, {
				mime: mediaRef.mime,
				size: mediaRef.size,
				name: mediaRef.name,
			});
			setSendTarget({ name: entry.displayName, descriptor, digest: mediaRef.digest });
		} catch (err) {
			setError(translateErrorMessage(err));
		} finally {
			openingSend.current = false;
		}
	}

	function sendMenuItem(entry) {
		const offer = sendMenuOffer({
			kind: entry.kind,
			inTrash,
			freed: Boolean(entry.blob && freedDigests.value.has(entry.blob)),
		});
		if (!offer.show) return null;
		return <SendFileMenuButton disabled={offer.disabled} onClick={() => openSend(entry)} />;
	}

	async function handleDelete(ids) {
		if (!window.confirm(ids.length > 1 ? t("files.moveManyToTrashConfirm", { count: ids.length }) : t("files.moveToTrashConfirm"))) return;
		for (const id of ids) await removeNode(id);
		setSelected(new Set());
	}

	async function handlePurge(id) {
		if (!window.confirm(t("files.purgeConfirm"))) return;
		await purgeNode(id);
	}

	async function handleRestore(id) {
		// Исходное расположение нигде не хранится отдельно (MATH.md: путь —
		// производная величина) — восстановление ведёт в корень, дальше
		// пользователь перемещает сам, если нужно другое место.
		await moveNode(id, ROOT_ID);
	}

	function copySelected() {
		if (selected.size === 0) return;
		copySelection([...selected]);
		setSelected(new Set());
	}
	function cutSelected() {
		if (selected.size === 0) return;
		cutSelection([...selected]);
		setSelected(new Set());
	}

	// §7 TASK.md: "работают Ctrl+C / Ctrl+X / Ctrl+V / Delete / F2 / Ctrl+Z".
	// Слушаем document, не files-shell: при входе в папку кнопка-имя
	// размонтируется и фокус уходит на body — иначе Ctrl+V молчит.
	// Игнорируем, если фокус в поле ввода (не перехватывать обычный текстовый
	// copy/paste пользователя внутри формы переименования/создания папки).
	useEffect(() => {
		function handleKeyDown(e) {
			const action = filesShortcut(e, { selectedCount: selected.size, hasClipboard: clipboardHasContent.value, active: view === "own" && !inTrash && !sendTarget });
			if (!action) return;
			if (action === "rename") {
				const [id] = selected;
				const entry = entries.find((en) => en.id === id);
				if (!entry) return;
				e.preventDefault();
				startRename(entry);
				return;
			}
			e.preventDefault();
			if (action === "copy") copySelected();
			else if (action === "cut") cutSelected();
			else if (action === "paste") pasteHere();
			else if (action === "undo") undo();
			else if (action === "delete") handleDelete([...selected]);
		}
		document.addEventListener("keydown", handleKeyDown);
		return () => document.removeEventListener("keydown", handleKeyDown);
	});

	function openRowActionsMenu(e) {
		const details = e.currentTarget.querySelector("details.menu");
		if (!details) return;
		e.preventDefault();
		details.open = true;
	}

	if (!ready) return null;

	return (
		<>
		<Screen
			// Внутри полученной доли — стрелка «назад» перед заголовком (вместо кнопки «К списку долей» в теле).
			breadcrumb={
				view !== "shared"
					? undefined
					: openMountId !== null
						? { label: t("files.sharedHubButton"), onBack: () => setOpenMountId(null) }
						: { label: t("files.myFilesTab"), onBack: () => setView("own") }
			}
			// Живой фидбег: пункт меню назывался "Хранилище", а сюда попадали на
			// экран "Файлы" — разнобой в названии одного и того же места.
			// sidebarCard.storageMenuItem переименован в "Файлы" (account-card.jsx),
			// плюс имя пользователя — тот же приём, что "Профиль и аватар"/
			// "Секретная фраза".
			title={
				view === "shared"
					? openMountId !== null && mountForNode(activeMounts.value, openMountId)
						? mountListLabel(mountForNode(activeMounts.value, openMountId), projected.value.nodes, profiles.value).title
						: t("files.sharedHubButton")
					: path[path.length - 1]?.name || t("nav.files")
			}
			actions={
				view === "own" ? (
					<>
						<button type="button" class="btn btn--primary screen-cta" onClick={triggerFileUpload} disabled={!!uploadFiles} aria-label={t("files.uploadFileButton")} title={t("files.uploadFileButton")}>
							<IconUpload aria-hidden="true" /> <span class="btn-label">{t("files.uploadFileButton")}</span>
						</button>
						<input
							ref={fileInputRef}
							type="file"
							multiple
							onChange={handleFilesSelected}
							style={{ display: "none" }}
							aria-label={t("files.selectFilesAria")}
						/>
					</>
				) : undefined
			}
			tabs={view === "shared" && openMountId === null ? <SharedTabs tab={sharedTab} onTab={setSharedTab} tabsId={sharedTabsId} /> : undefined}
			slices={
				view === "own" ? (
					<div class="screen-tools">
						<div class="screen-tools__scroll">
							<MediaSlices fit counts={typeCounts} active={typeFilter} onSelect={setTypeFilter} />
						</div>
						<div class="screen-tools__icons">
							<button type="button" class="icon-btn" onClick={() => setNewFolderOpen((v) => !v)} aria-label={t("files.newFolderButton")} title={t("files.newFolderButton")} aria-expanded={newFolderOpen}>
								<IconFolderPlus aria-hidden="true" />
							</button>
							<button
								type="button"
								class="icon-btn"
								aria-label={unseenShared > 0 ? `${t("files.sharedHubButton")} · ${tPlural("files.sharedNewCount", unseenShared)}` : t("files.sharedHubButton")}
								title={t("files.sharedHubButton")}
								onClick={() => {
									setOpenMountId(null);
									setView("shared");
								}}
							>
								<IconPeople aria-hidden="true" />
								{unseenShared > 0 ? <span class="badge screen-tools__badge">{unseenShared}</span> : null}
							</button>
							{!inTrash && (
								<button type="button" class="icon-btn" onClick={() => openFolder(TRASH_ID)} aria-label={t("files.trashButton")} title={t("files.trashButton")}>
									<IconTrash />
								</button>
							)}
							{clipboardHasContent.value && !inTrash && (
								<button
									type="button"
									class="icon-btn"
									onClick={() => pasteHere()}
									aria-label={t("files.pasteButton", { count: clipboard.value.selection.length })}
									title={t("files.pasteButton", { count: clipboard.value.selection.length })}
								>
									<IconCopy />
								</button>
							)}
							{canUndo.value && (
								<button type="button" class="icon-btn" onClick={undo} aria-label={t("common.undo")} title={t("common.undo")}>
									<IconRestore />
								</button>
							)}
						</div>
					</div>
				) : null
			}
		>
			{view === "shared" && openMountId === null ? (
				<SharedHub tab={sharedTab} tabsId={sharedTabsId} ownerPubkey={ownerPubkey} openMountView={openMountView} handleUnmountShare={handleUnmountShare} openAccess={openAccessPanel} />
			) : view === "shared" ? (
				<MountsView
					openMountId={openMountId}
					mountFolderId={mountFolderId}
					setMountFolderId={setMountFolderId}
					openMountView={openMountView}
					closeMountView={() => setOpenMountId(null)}
					handleSaveToOwn={handleSaveToOwn}
					handleUnmountShare={handleUnmountShare}
					saveProgress={saveProgress}
				/>
			) : (
			<div ref={containerRef} tabIndex={-1} class="files-shell stack" style={{ "--gap": "var(--space-m)" }}>
				{path.length > 1 && (
					<nav class="row t-hint" style={{ "--gap": "var(--space-3xs)", "--align": "center" }} aria-label={t("files.breadcrumbAria")}>
						{path.map((crumb, i) => (
							<span key={crumb.id} class="row" style={{ "--gap": "var(--space-3xs)", "--align": "center" }}>
								{i > 0 && <IconChevronRight aria-hidden="true" />}
								{i === path.length - 1 ? (
									<span>{crumb.name}</span>
								) : (
									<button type="button" class="crumb-btn" onClick={() => openFolder(crumb.id)}>
										{crumb.name}
									</button>
								)}
							</span>
						))}
					</nav>
				)}

				{typeFilter !== "all" && TYPE_MODE[typeFilter] && (
					<div ref={modeBarRef} class="mode-bar row" style={{ "--gap": "var(--space-xs)", "--align": "center" }}>
						<span class="mode-bar__title">
							{(() => {
								const Icon = TYPE_MODE[typeFilter].Icon;
								return <Icon aria-hidden="true" />;
							})()}
							{t(TYPE_MODE[typeFilter].labelKey)}
							<span class="mode-bar__n">({entries.length})</span>
						</span>
						<span class="grow" />
						{TYPE_MODE[typeFilter].playKey && entries.some((e) => e.kind === "file") && (
							<button
								type="button"
								class="btn btn--secondary rigid"
								onClick={() => openVisibleMedia(null)}
								disabled={mediaButtonsBusy}
								aria-busy={mediaButtonsBusy ? "true" : undefined}
							>
								<IconPlayerPlay aria-hidden="true" /> <span class="btn-label">{t(TYPE_MODE[typeFilter].playKey)}</span>
							</button>
						)}
						<div class="seg seg--icons" role="group" aria-label={t("files.viewToggleAria")}>
							<button
								type="button"
								class="seg__opt"
								aria-label={t("files.viewListAria")}
								aria-pressed={layout === "list"}
								title={t("files.viewListAria")}
								onClick={() => setLayoutForType("list")}
							>
								<IconViewList />
							</button>
							<button
								type="button"
								class="seg__opt"
								aria-label={t("files.viewGridAria")}
								aria-pressed={layout === "grid"}
								title={t("files.viewGridAria")}
								onClick={() => setLayoutForType("grid")}
							>
								<IconSquaresFour />
							</button>
						</div>
						<button type="button" class="icon-btn rigid" aria-label={t("files.clearTypeFilterAria")} onClick={clearTypeFilter}>
							<IconCross />
						</button>
					</div>
				)}

				<div class="search files-search">
					<IconMagnifyingGlass aria-hidden="true" />
					<label class="visually-hidden" for="file-search">
						{t("files.filterLabel")}
					</label>
					<input
						id="file-search"
						type="search"
						class="search__input"
						value={searchInput}
						onInput={(e) => setSearchInput(e.currentTarget.value)}
						placeholder={t("files.searchPlaceholder")}
					/>
				</div>

				{clipboardHasContent.value && !inTrash && (
					<div class="row file-selection-toolbar" style={{ "--gap": "var(--space-s)", "--align": "center" }} role="status">
						<span>
							{clipboard.value.state === "cut"
								? t("files.clipboardCut", { count: clipboard.value.selection.length })
								: t("files.clipboardCopied", { count: clipboard.value.selection.length })}
						</span>
						<button type="button" class="btn btn--secondary bar" style={{ "--gap": "var(--space-2xs)", "--align": "center" }} onClick={() => pasteHere()}>
							{t("files.pasteHere")}
						</button>
						<button type="button" class="btn btn--secondary" onClick={cancelSelection}>
							{t("common.cancel")}
						</button>
					</div>
				)}

				{newFolderOpen && (
					<form class="row file-new-folder-form" style={{ "--gap": "var(--space-s)", "--align": "center" }} onSubmit={handleCreateFolder}>
						<label class="visually-hidden" for="new-folder-name">
							{t("files.folderNameLabel")}
						</label>
						<input id="new-folder-name" type="text" value={newFolderName} onInput={(e) => setNewFolderName(e.currentTarget.value)} placeholder={t("files.folderNameLabel")} autoFocus />
						<button class="btn btn--secondary" type="submit">{t("common.create")}</button>
						<button type="button" class="btn btn--secondary" onClick={() => setNewFolderOpen(false)}>
							{t("common.cancel")}
						</button>
					</form>
				)}
				{error && (
					<p role="alert" style={{ color: "var(--bad)" }}>
						{error}
					</p>
				)}
				{uploadFiles && <UploadProgressPanel files={uploadFiles} onCancel={cancelUpload} />}
				{uploadError && (
					<p role="alert" style={{ color: "var(--bad)" }}>
						{uploadError}
					</p>
				)}
				<ShareSendingStatus />

				{selected.size > 0 && (
					<div class="row file-selection-toolbar" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
						<span>{t("files.selectionCount", { count: selected.size })}</span>
						<button type="button" class="btn btn--secondary" onClick={copySelected}>
							<IconCopy /> {t("common.copy")}
						</button>
						<button type="button" class="btn btn--secondary" onClick={cutSelected}>
							<IconScissors /> {t("files.cutButton")}
						</button>
						<button type="button" class="btn btn--secondary" onClick={() => handleDelete([...selected])}>
							<IconTrash /> {t("common.delete")}
						</button>
						<button type="button" class="btn btn--secondary" onClick={() => setSelected(new Set())}>
							{t("files.clearSelectionButton")}
						</button>
					</div>
				)}

				{entries.length === 0 ? (
					<div class="stack" style={{ "--gap": "var(--space-s)" }}>
						<p style={{ color: "var(--muted)" }}>
							{inTrash ? t("files.trashEmpty") : typeFilter !== "all" ? t("files.typeEmpty") : t("files.folderEmpty")}
						</p>
						{!inTrash && clipboardHasContent.value && typeFilter === "all" && (
							<button type="button" class="btn btn--secondary bar" style={{ "--gap": "var(--space-2xs)", "--align": "center", alignSelf: "start" }} onClick={() => pasteHere()}>
								{t("files.pasteHere")}
							</button>
						)}
					</div>
				) : layout === "grid" ? (
					<ul role="list" class="file-grid">
						{entries.map((entry) => (
							<li key={entry.id} class="file-tile" onContextMenu={openRowActionsMenu}>
								{/* Найдено пользователем — плитка (сама картинка/иконка) была
								    некликабельна, открывал файл только текстовый подпись-линк
								    ПОД ней (легко не заметить) — "кликаешь по ним и ничего".
								    Тот же обработчик, что у file-tile__name ниже. */}
								<button
									type="button"
									class="file-tile__frame"
									onClick={(e) => {
										if (entry.kind !== "dir") setMediaOrigin(e.currentTarget.getBoundingClientRect());
										openEntry(entry);
									}}
								>
									{entry.kind === "dir" ? (
										sharedNodeIds.value.has(entry.id) || mountForNode(activeMounts.value, entry.id) ? (
											<SharedFolderIcon received={!!mountForNode(activeMounts.value, entry.id)} />
										) : (
											<IconFolder aria-hidden="true" class="icon" />
										)
									) : (
										<FileThumbnail entry={entry} ownerPubkey={ownerPubkey} imgClass="" maxDimension={TILE_THUMBNAIL_SIZE} />
									)}
								</button>
								{!inTrash && (
									<div class="file-tile__menu" onClick={(e) => e.stopPropagation()}>
										<ActionsMenu label={t("files.rowActionsAria", { name: entry.displayName })}>
											<button type="button" onClick={() => startRename(entry)}>
												<IconPencil /> {t("contacts.renameAction")}
											</button>
											<button type="button" onClick={() => copySelection([entry.id])}>
												<IconCopy /> {t("common.copy")}
											</button>
											<button type="button" onClick={() => cutSelection([entry.id])}>
												<IconScissors /> {t("files.cutButton")}
											</button>
											{entry.kind === "dir" && clipboardHasContent.value && !clipboard.value.selection.includes(entry.id) && (
												<button type="button" onClick={() => pasteHere(entry.id)}>
													{t("files.pasteInto")}
												</button>
											)}
											{entry.kind === "dir" &&
												(sharedNodeIds.value.has(entry.id) ? (
													<button type="button" onClick={() => openAccessPanel(entry.id)}>
														<IconPeople /> {t("files.manageAccessButton")}
													</button>
												) : (
													<button type="button" onClick={() => openShareDialog(entry.id)}>
														<IconPeople /> {t("files.shareButton")}
													</button>
												))}
											{entry.kind === "file" && (
												<button type="button" onClick={() => downloadEntry(entry)} disabled={downloadingId === entry.id}>
													<IconDownload /> {downloadingId === entry.id ? t("attachment.downloading") : t("attachment.download")}
												</button>
											)}
											{sendMenuItem(entry)}
											<button type="button" class="danger" onClick={() => handleDelete([entry.id])}>
												<IconTrash /> {t("common.delete")}
											</button>
										</ActionsMenu>
									</div>
								)}
								<button
									type="button"
									class="file-tile__name truncate"
									style={{ "--lines": 1 }}
									onClick={(e) => {
										if (entry.kind !== "dir") setMediaOrigin(e.currentTarget.getBoundingClientRect());
										openEntry(entry);
									}}
								>
									{entry.displayName}
								</button>
								<FileMetaLabel entry={entry} ownerPubkey={ownerPubkey} class="file-tile__meta t-hint" />
							</li>
						))}
					</ul>
				) : (
					<>
						<div ref={anchorRef} aria-hidden="true" />
						<table class={"file-table" + (inTrash ? " file-table--trash" : "")}>
							<FileTableHead sortKey={sortKey} sortDir={sortDir} onSort={changeSort} />
							<tbody>
								{windowStart > 0 && (
									<tr class="file-table__spacer" aria-hidden="true" style={{ height: `${windowStart * ROW_HEIGHT_PX}px` }}>
										<td colSpan={7} />
									</tr>
								)}
								{visibleEntries.map((entry) => (
									<tr
										key={entry.id}
										class={"file-row" + (dragOverId === entry.id ? " file-row--drag-over" : "")}
										onContextMenu={openRowActionsMenu}
										draggable={!inTrash && renamingId !== entry.id}
										onDragStart={(e) => handleRowDragStart(entry, e)}
										onDragEnd={handleRowDragEnd}
										onDragOver={entry.kind === "dir" ? (e) => handleFolderDragOver(entry, e) : undefined}
										onDragLeave={entry.kind === "dir" ? () => handleFolderDragLeave(entry) : undefined}
										onDrop={entry.kind === "dir" ? (e) => handleFolderDrop(entry, e) : undefined}
									>
										<td class="file-table__icon">
											{entry.kind === "dir" ? (
												sharedNodeIds.value.has(entry.id) || mountForNode(activeMounts.value, entry.id) ? (
													<SharedFolderIcon received={!!mountForNode(activeMounts.value, entry.id)} />
												) : (
													<IconFolder aria-hidden="true" class="icon file-row-icon" />
												)
											) : (
												<FileThumbnail entry={entry} ownerPubkey={ownerPubkey} />
											)}
										</td>
										<td>
											{renamingId === entry.id ? (
												<form class="row file-rename-form" style={{ "--gap": "var(--space-s)", "--align": "center" }} onSubmit={submitRename}>
													<label class="visually-hidden" for={`rename-${entry.id}`}>
														{t("files.newNameLabel")}
													</label>
													<input id={`rename-${entry.id}`} type="text" value={renameValue} onInput={(e) => setRenameValue(e.currentTarget.value)} autoFocus />
													<button type="submit" class="icon-btn" aria-label={t("common.save")}>
														<IconCheck />
													</button>
													<button type="button" class="icon-btn" onClick={() => setRenamingId(null)} aria-label={t("files.cancelRenameAria")}>
														<IconCross />
													</button>
												</form>
											) : (
												<button
													type="button"
													class="file-row-name"
													title={entry.displayName}
													onClick={(e) => {
														if (entry.kind !== "dir") setMediaOrigin(e.currentTarget.getBoundingClientRect());
														openEntry(entry);
													}}
												>
													<span class="file-row-title">{entry.displayName}</span>
													<small class="file-row-sub t-hint">
														{entry.kind === "dir" ? t("files.kindFolder") : fileExtLabel(entry.displayName)}
														{manifestInfo[entry.id]?.size ? ` · ${formatFileSize(manifestInfo[entry.id].size)}` : ""}
														{fileDateLabel(entry) ? ` · ${fileDateLabel(entry)}` : ""}
													</small>
												</button>
											)}
											{renamingId !== entry.id && <ShareCaption entry={entry} onOpenAccess={openAccessPanel} />}
										</td>
										<td class="file-table__type">
											<small class="file-row-status">{entry.kind === "dir" ? t("files.kindFolder") : fileExtLabel(entry.displayName)}</small>
										</td>
										<td class="file-table__size">
											<FileSizeCell entry={entry} size={manifestInfo[entry.id]?.size} />
										</td>
										<td class="file-table__size file-table__date">
											<small class="file-row-status">{fileDateLabel(entry)}</small>
										</td>
										<td class="file-table__access">
											{entry.kind === "dir" && sharedNodeIds.value.has(entry.id) && (
												// Колонка узкая: здесь иконка и число читателей, имена — во всплывающей подсказке и в листе «Доступ».
												<button
													type="button"
													class="file-row-share"
													onClick={() => openAccessPanel(entry.id)}
													title={granteeNames(shareGrantees.value.get(entry.id), profiles.value, 5)}
													aria-label={t("files.accessSheetTitle", { name: entry.displayName })}
												>
													<IconPeople aria-hidden="true" /> {shareGrantees.value.get(entry.id)?.length ?? 0}
												</button>
											)}
										</td>
										<td class="file-table__actions">
											{inTrash ? (
												<>
													<button type="button" class="btn btn--secondary" onClick={() => handleRestore(entry.id)} aria-label={t("files.restoreButton")} title={t("files.restoreButton")}>
														<IconRestore /> <span class="slice__label">{t("files.restoreButton")}</span>
													</button>
													<button type="button" class="btn btn--danger" onClick={() => handlePurge(entry.id)} aria-label={t("files.purgeButton")} title={t("files.purgeButton")}>
														<IconTrash /> <span class="slice__label">{t("files.purgeButton")}</span>
													</button>
												</>
											) : (
									<ActionsMenu label={t("files.rowActionsAria", { name: entry.displayName })}>
										<button type="button" onClick={() => startRename(entry)}>
											<IconPencil /> {t("contacts.renameAction")}
										</button>
										<button type="button" onClick={() => copySelection([entry.id])}>
											<IconCopy /> {t("common.copy")}
										</button>
										<button type="button" onClick={() => cutSelection([entry.id])}>
											<IconScissors /> {t("files.cutButton")}
										</button>
										{entry.kind === "dir" && clipboardHasContent.value && !clipboard.value.selection.includes(entry.id) && (
											<button type="button" onClick={() => pasteHere(entry.id)}>
												{t("files.pasteInto")}
											</button>
										)}
										{entry.kind === "dir" && (
											sharedNodeIds.value.has(entry.id) ? (
												<button type="button" onClick={() => openAccessPanel(entry.id)}>
													<IconPeople /> {t("files.manageAccessButton")}
												</button>
											) : (
												<button type="button" onClick={() => openShareDialog(entry.id)}>
													<IconPeople /> {t("files.shareButton")}
												</button>
											)
										)}
										{entry.kind === "file" && (
											<button type="button" onClick={() => downloadEntry(entry)} disabled={downloadingId === entry.id}>
												<IconDownload /> {downloadingId === entry.id ? t("attachment.downloading") : t("attachment.download")}
											</button>
										)}
										{sendMenuItem(entry)}
										<button type="button" class="danger" onClick={() => handleDelete([entry.id])}>
											<IconTrash /> {t("common.delete")}
										</button>
									</ActionsMenu>
											)}
										</td>
									</tr>
								))}
								{windowEnd < entries.length && (
									<tr class="file-table__spacer" aria-hidden="true" style={{ height: `${(entries.length - windowEnd) * ROW_HEIGHT_PX}px` }}>
										<td colSpan={7} />
									</tr>
								)}
							</tbody>
						</table>
					</>
				)}
			</div>
			)}
		</Screen>
		<ShareFlowDialogs flow={share} />
		{sendTarget && (
			<SendFileHost
				fileName={sendTarget.name}
				attachment={sendTarget.descriptor}
				manifestDigest={sendTarget.digest}
				onClose={() => setSendTarget(null)}
			/>
		)}
		{docInfo && (
			<FileInfoDialog entry={docInfo.entry} mediaRef={docInfo.mediaRef} onClose={() => setDocInfo(null)} />
		)}
		</>
	);
}
