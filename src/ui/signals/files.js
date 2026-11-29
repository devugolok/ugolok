// Мост между чистым domain/files и UI (CONTRACTS.md, этап 53) — тот же
// простой паттерн, что ui/signals/journal.js: сигнал пересчитывается из
// текущего состояния, действия пользователя вызывают domain-функции, потом
// пересохраняют и обновляют сигнал. Здесь чуть сложнее (собственный
// Lamport-счётчик, undo-стек) — но принцип тот же.
import { signal, computed } from "@preact/signals";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { createInitialState, merge, project, walkLiveNodes, ROOT_ID, TRASH_ID, LOST_FOUND_ID } from "../../domain/files/tree.js";
import { carriedTimes } from "../../domain/files/node-times.js";
import { createFolder as opCreateFolder, createFile as opCreateFile, rename as opRename, move as opMove, copy as opCopy, remove as opRemove, purge as opPurge, setMime as opSetMime, PreconditionError, ASCEND_LIMIT } from "../../domain/files/ops.js";
import { saveTreeState, loadTreeState, loadFilesClockValue, saveFilesClockValue, saveFileKey, getFileKey, listUnannouncedFileKeys, markFileKeyAnnounced } from "../../domain/files/store.js";
import { buildFilesLogEvent, parseFilesLogEvent, KIND_FILES_OP, KIND_FILES_OP_LEGACY } from "../../domain/files/sync.js";
import { db } from "../../core/store/database.js";
import { dbKeySig, onLock } from "./auth.js";
import { publishDurably } from "../../core/store/outbox.js";
import { createClipboard, copyToClipboard, cutToClipboard, paste as pasteClipboard, cancelClipboard, hasClipboardItems } from "../../domain/files/clipboard.js";
import { createUndoStack, pushUndo, popUndo, canUndo as canUndoNow, recordMove, recordRename, recordCreate } from "../../domain/files/undo.js";
import { createLamportClock } from "../../core/sync/lamport.js";
import { getOrCreateDeviceId } from "../../domain/identity/device.js";
import { routeOpsToShares } from "../../domain/files/share-sync.js";
import { uploadTarget } from "../../domain/files/servers.js";
import { readLocalOriginal, clearLocalOriginals } from "../../domain/files/local-originals.js";
import { pushToast } from "./toasts.js";
import { t } from "./i18n.js";

// Дребезг публикации (CONTRACTS.md, этап 53 И5, задача 5.2) — середина
// диапазона 200-500мс TASK.md §6. Серия быстрых правок ОДНОГО узла (или
// нескольких подряд) даёт ОДНО сетевое событие, не одно на правку.
const PUBLISH_DEBOUNCE_MS = 300;

export const treeState = signal(createInitialState());
export const currentFolderId = signal(ROOT_ID);
export const clipboard = signal(createClipboard());
export const selectedIds = signal(new Set());
export const canUndo = signal(false);
export const clipboardHasContent = computed(() => hasClipboardItems(clipboard.value, treeState.value.nodes));

export const projected = computed(() => project(treeState.value));

// currentEntries — живые (не purged) дети текущей папки, разыменованные из
// projected.nodes. Компонент сам сортирует (sort.js) — здесь только состав.
export const currentEntries = computed(() => visibleFolderEntries(projected.value, currentFolderId.value));

// Системные узлы дерева (tree.js) называются по-русски/по-английски внутри CRDT
// («Корзина», «lost+found») — в интерфейсе их имя по текущей локали.
export function systemNodeName(id, fallback) {
	if (id === ROOT_ID) return t("nav.files");
	if (id === TRASH_ID) return t("files.trashButton");
	if (id === LOST_FOUND_ID) return t("files.lostFoundName");
	return fallback;
}

// Живой тест 2026-10-21: в корне «Файлов» висела служебная папка «lost+found».
// Она нужна только когда в неё что-то попало (осиротевшие при конфликте узлы) —
// пустую не показываем, непустую — под понятным именем.
export function visibleFolderEntries(R, folderId) {
	const ids = R.children.get(folderId) ?? [];
	return ids
		.filter((id) => id !== LOST_FOUND_ID || (R.children.get(LOST_FOUND_ID) ?? []).length > 0)
		.map((id) => {
			const node = R.nodes.get(id);
			return { id, ...node, displayName: systemNodeName(id, node?.displayName) };
		});
}

export const breadcrumbPath = computed(() => {
	const R = projected.value;
	const path = [];
	let cur = currentFolderId.value;
	let steps = 0;
	while (cur !== null && steps < 128) {
		const node = R.nodes.get(cur);
		if (!node) break;
		path.unshift({ id: cur, name: systemNodeName(cur, node.displayName) });
		cur = node.parent;
		steps += 1;
	}
	return path;
});

let undoStack = createUndoStack();
let lamportClock = null;
let cachedDeviceId = null;
let cachedOwnerPubkey = null;
let cachedPrivKey = null;
let cachedPublish = null;
let pendingOps = [];
let publishTimer = null;
// Дерево в сигнале совпадает с files_nodes этого владельца. До первого
// открытия «Файлов» сигнал — пустой createInitialState(), а в базе уже
// может лежать настоящее дерево. Фоновый грант доли не имеет права
// сохранить пустой снимок поверх него.
let treeHydratedFor = null;
let hydrateGeneration = 0;

export function resetFilesSession() {
	hydrateGeneration += 1;
	cachedOwnerPubkey = null;
	cachedPrivKey = null;
	cachedPublish = null;
	cachedDeviceId = null;
	lamportClock = null;
	treeHydratedFor = null;
	pendingOps = [];
	if (publishTimer) clearTimeout(publishTimer);
	publishTimer = null;
	treeState.value = createInitialState();
	currentFolderId.value = ROOT_ID;
	undoStack = createUndoStack();
	canUndo.value = false;
	clipboard.value = createClipboard();
	clearLocalOriginals(); // ссылки на исходные файлы не переживают блокировку
	shareSending.value = null;
}

onLock(resetFilesSession);

export async function ensureFilesTreeLoaded(ownerPubkey) {
	if (treeHydratedFor === ownerPubkey) return;
	const generation = hydrateGeneration;
	const loaded = await loadTreeState(ownerPubkey);
	if (generation !== hydrateGeneration || treeHydratedFor === ownerPubkey) return;
	if (loaded.nodes.has(ROOT_ID)) {
		treeState.value = loaded;
	} else if (treeHydratedFor !== null) {
		treeState.value = createInitialState();
	}
	treeHydratedFor = ownerPubkey;
	if (cachedOwnerPubkey !== ownerPubkey) lamportClock = null;
}

// publish НЕ импортируется из signals/transport.js напрямую (иначе модуль
// не тестируется без реальной сети) — передаётся явно через initFiles, по
// прецеденту configureContactRuntime({ownerPubkey, privKey, dbKey, publish})
// (ui/signals/contacts.js). Ошибка публикации — best-effort (тот же
// принцип, что saveUiSettings): локальное состояние уже применено и
// сохранено ДО постановки в очередь, сбой сети не откатывает его.
function queueForPublish(ops) {
	if (!cachedPublish || ops.length === 0) return;
	pendingOps.push(...ops);
	clearTimeout(publishTimer);
	publishTimer = setTimeout(flushPendingOps, PUBLISH_DEBOUNCE_MS);
}

function flushPendingOps() {
	publishTimer = null;
	if (pendingOps.length === 0) return;
	const ops = pendingOps;
	pendingOps = [];
	const event = buildFilesLogEvent(cachedPrivKey, ops);
	// AUDIT-EGOROD A2: через постоянный outbox — правка дерева файлов не теряется
	// при закрытой вкладке/обрыве связи/отказе relay, drain доставит позже.
	publishDurably(event, cachedPublish, dbKeySig.value).catch(() => {});
}

// AUDIT-EGOROD A2: операции, накопленные в окне дебаунса (300 мс), живут только в
// памяти — при закрытии/сворачивании вкладки сбрасываем их СРАЗУ (запись в
// IndexedDB стартует синхронно, браузер обычно успевает её завершить).
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
	window.addEventListener("pagehide", () => {
		if (publishTimer) clearTimeout(publishTimer);
		flushPendingOps();
	});
	document.addEventListener?.("visibilitychange", () => {
		if (document.visibilityState === "hidden") {
			if (publishTimer) clearTimeout(publishTimer);
			flushPendingOps();
		}
	});
}

// Экспортирована (этап 53 И6, задача 6.7) — ui/signals/mounts.js нужна ТА
// ЖЕ метка Лампорта дерева файлов для mount()'s createFolder (узел-ссылка —
// ОБЫЧНАЯ локальная операция над ЭТИМ ЖЕ деревом, CONTRACTS.md 6.3). Два
// НЕЗАВИСИМЫХ счётчика для одного дерева расходились бы — единый источник
// (эта функция) устраняет класс гонки целиком: JS однопоточен, lamportClock.tick()
// синхронен, поэтому ЛЮБЫЕ два "параллельных" вызова label() (из UI-события
// И из фонового подписчика гранта) гарантированно сериализуются на разные
// counter. ownerPubkeyForInit — самоинициализация: входящий грант (mounts.js)
// может прийти РАНЬШЕ, чем пользователь хоть раз откроет "Файлы" в сессии
// (initFiles() тогда ещё не вызывалась) — без него label() бросала бы
// "initFiles() ещё не вызван" для полностью легитимного фонового случая.
export async function label(ownerPubkeyForInit) {
	const ownerPubkey = cachedOwnerPubkey ?? ownerPubkeyForInit;
	if (!ownerPubkey) throw new Error("files: initFiles() ещё не вызван и ownerPubkeyForInit не передан");
	if (!lamportClock) {
		cachedDeviceId = cachedDeviceId ?? (await getOrCreateDeviceId());
		const initialCounter = await loadFilesClockValue(ownerPubkey);
		lamportClock = createLamportClock(initialCounter);
	}
	const counter = lamportClock.tick();
	await saveFilesClockValue(ownerPubkey, counter);
	return { counter, deviceId: cachedDeviceId };
}

// privKey/publish — новые параметры (CONTRACTS.md, этап 53 И5, задача
// 5.2/5.3): нужны для дребезг-публикации локальных операций и для фолда
// уже осевшего в db.events сетевого журнала при первом открытии экрана в
// сессии. Вызывающая сторона (files.jsx) передаёт privKeySig.value и
// publish из transport.js.
export async function initFiles(ownerPubkey, privKey, publish) {
	const ownerChanged = cachedOwnerPubkey !== ownerPubkey;
	const hydratedBefore = treeHydratedFor === ownerPubkey;
	const generation = ++hydrateGeneration;
	cachedOwnerPubkey = ownerPubkey;
	cachedPrivKey = privKey;
	cachedPublish = publish;
	cachedDeviceId = await getOrCreateDeviceId();
	const initialCounter = await loadFilesClockValue(ownerPubkey);
	lamportClock = createLamportClock(initialCounter);

	const loaded = await loadTreeState(ownerPubkey);
	if (generation !== hydrateGeneration) return;
	if (!hydratedBefore && treeHydratedFor === ownerPubkey) {
		// Пока читали базу, фоновый грант уже подгрузил дерево и мог дописать
		// узел-ссылку. Снимок loaded снят раньше и стёр бы её.
	} else if (loaded.nodes.has(ROOT_ID)) {
		treeState.value = loaded;
	} else {
		// Первое обращение этого владельца к разделу "Файлы" — loadTreeState
		// на пустой БД возвращает пустую карту (store.js хранит РОВНО то, что
		// сохранено, системные узлы не подразумевает сам). createInitialState()
		// даёт их — сразу же персистируем, иначе следующий initFiles() снова
		// попадёт сюда же.
		treeState.value = createInitialState();
		await saveTreeState(ownerPubkey, treeState.value);
	}
	treeHydratedFor = ownerPubkey;
	currentFolderId.value = ROOT_ID;
	if (ownerChanged) clipboard.value = createClipboard();
	undoStack = createUndoStack();
	canUndo.value = false;

	// Подтягиваем весь ранее накопленный сетевой журнал СРАЗУ при открытии
	// экрана (не ждём живого onEvent) — если privKey ещё недоступен (не
	// должно случаться в норме, но initFiles не обязан на это полагаться),
	// пропускаем без падения.
	if (privKey) {
		await rebuildFilesLog(ownerPubkey, privKey);
		// Этап 57 — довыдача fileKey файлам, созданным ДО этого фикса (см.
		// backfillOwnFileKeys выше). publish может быть undefined (та же
		// ситуация, что дребезг публикации без сети) — best-effort, не блокирует.
		if (publish) await backfillOwnFileKeys(ownerPubkey, privKey, publish);
	}
}

// Экспортирована (этап 53 И6, задача 6.7) — тот же случай, что label() выше:
// mounts.js применяет свои create/purge-опы (mount()/unmount()/saveToOwn) К
// ЭТОМУ ЖЕ дереву файлов, переиспользуя ВСЮ существующую персистентность/
// публикацию, а не дублируя её. ownerPubkeyForInit — тот же принцип
// самоинициализации, что у label().
export async function applyAndPersist(ops, ownerPubkeyForInit) {
	const ownerPubkey = ownerPubkeyForInit ?? cachedOwnerPubkey;
	if (!ownerPubkey) throw new Error("files: initFiles() ещё не вызван и ownerPubkeyForInit не передан");
	await ensureFilesTreeLoaded(ownerPubkey);
	const before = treeState.value;
	treeState.value = merge(treeState.value, ops);
	await saveTreeState(ownerPubkey, treeState.value);
	queueForPublish(ops);
	scheduleShareRouting(ownerPubkey, before, ops);
}

// Живая общая папка: правка внутри расшаренного поддерева уходит читателям отдельным событием
// (domain/files/share-sync.js). Фоном и по очереди: перезаливка файла под ключ доли занимает секунды
// и не должна держать интерфейс; порядок правок сохраняется цепочкой. Сбой — две повторные попытки
// (2 с и 8 с), потом уведомление: молча потерянное обновление доли означало бы «читатель не видит файл».
const SHARE_ROUTE_RETRY_DELAYS_MS = [2000, 8000];
let shareRouteChain = Promise.resolve();

// «Отправляю читателям…» (выбор пользователя после живого прогона 0.0.27): владелец видит, что файл
// ещё уходит читателям общей папки. { name, percent, waiting } | null; waiting — сколько правок
// ждёт своей очереди после текущей. Плашка — screens/files (ShareSendingStatus).
export const shareSending = signal(null);
let shareRouteJobs = 0;

function scheduleShareRouting(ownerPubkey, before, ops) {
	if (!cachedPublish || !cachedPrivKey || ops.length === 0) return;
	const privKey = cachedPrivKey;
	const dbKey = dbKeySig.value;
	const publish = cachedPublish;
	shareRouteJobs += 1;
	const onRouteFileProgress = ({ name, fraction }) => {
		shareSending.value = { name, percent: Math.max(0, Math.min(100, Math.round((fraction ?? 0) * 100))), waiting: Math.max(0, shareRouteJobs - 1) };
	};
	shareRouteChain = shareRouteChain.then(async () => {
		try {
			await routeWithRetries();
		} finally {
			shareRouteJobs = Math.max(0, shareRouteJobs - 1);
			shareSending.value = null;
		}
	});
	async function routeWithRetries() {
		for (let attempt = 0; ; attempt++) {
			try {
				await routeOpsToShares({
					ownerPubkey,
					ownerPrivKey: privKey,
					dbKey,
					before,
					ops,
					// через постоянный outbox, как остальные события дерева: событие для читателей не теряется при обрыве связи
					publish: (event) => publishDurably(event, publish, dbKey),
					// readLocalOriginal — только что загруженный файл перезаливается с устройства, без скачивания обратно
					opts: { serverUrl: uploadTarget(), privateKey: privKey, readLocalOriginal, onRouteFileProgress },
				});
				return;
			} catch (err) {
				if (attempt >= SHARE_ROUTE_RETRY_DELAYS_MS.length) {
					console.warn("share-sync: не удалось передать изменения читателям доли", err);
					pushToast({ title: t("files.shareSyncFailedTitle"), body: t("files.shareSyncFailedBody") });
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, SHARE_ROUTE_RETRY_DELAYS_MS[attempt]));
			}
		}
	}
}

// Дождаться, пока очередь передачи читателям опустеет (тесты; уход со страницы не ждёт).
export function whenShareRoutingIdle() {
	return shareRouteChain;
}

// Фолд сетевого журнала (CONTRACTS.md/DESIGN.md, этап 53 И5, задача 5.3).
// Ленивая активация — осознанное отличие от rebuildUiSettings/rebuildGroups
// (те вызываются из ГЛОБАЛЬНОГО bootstrap независимо от экрана): дерево
// файлов не отображается нигде, кроме самого экрана "Файлы", поэтому
// no-op, если initFiles ещё не вызывался ДЛЯ ЭТОГО owner в этой сессии —
// не тратим цикл на 100% no-op для тех, кто ни разу не открывал "Файлы".
export async function rebuildFilesLog(ownerPubkey, privKey) {
	if (cachedOwnerPubkey !== ownerPubkey) return;

	const rows = [
		...(await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, KIND_FILES_OP]).toArray()),
		...(await db.table("events").where("[pubkey+kind]").equals([ownerPubkey, KIND_FILES_OP_LEGACY]).toArray()),
	];
	const allOps = [];
	let maxCounter = 0;
	for (const row of rows) {
		try {
			const ops = parseFilesLogEvent(row, privKey);
			for (const op of ops) {
				allOps.push(op);
				if (op.label && op.label.counter > maxCounter) maxCounter = op.label.counter;
			}
		} catch {
			// Повреждённое/нерасшифровываемое событие — пропустить, не ронять
			// фолд остальных валидных (тот же приём, что getChunk/getRange И4:
			// одна испорченная единица не портит весь результат).
		}
	}
	if (allOps.length === 0) {
		await collapseShareDuplicates(ownerPubkey);
		return;
	}

	// Этап 57 — create-операция может нести fileKey (журнал уже NIP-44-
	// шифруется владельцем самому себе, провезти секрет внутри безопасно) —
	// без этого шага файл виден в дереве, но НИКОГДА не расшифруется на этом
	// устройстве (найдено живой проверкой). Уже известный локально ключ не
	// перезаписывается — эта ветка только ДОБАВЛЯЕТ то, чего не хватало.
	for (const op of allOps) {
		if (op.type === "create" && op.kind === "file" && op.fileKey) {
			const existing = await getFileKey(ownerPubkey, dbKeySig.value, op.blob);
			if (existing === undefined) {
				await saveFileKey(ownerPubkey, dbKeySig.value, op.blob, hexToBytes(op.fileKey), true);
			}
		}
	}

	// ОДИН merge на ВСЮ пачку, ОДИН saveTreeState — I-BATCH (тот же инвариант,
	// что 2.7/3.9), не по одному пересчёту на событие.
	treeState.value = merge(treeState.value, allOps);
	await saveTreeState(ownerPubkey, treeState.value);

	if (lamportClock) {
		lamportClock.receive(maxCounter);
		await saveFilesClockValue(ownerPubkey, lamportClock.getValue());
	}
	await collapseShareDuplicates(ownerPubkey);
}

// Журнал файлов мог принести узел-ссылку, а грант — второй. Схлопывание
// живёт в mounts.js; статический импорт зациклил бы модули.
async function collapseShareDuplicates(ownerPubkey) {
	if (!dbKeySig.value) return;
	const { collapseDuplicateShareFolders } = await import("./mounts.js");
	await collapseDuplicateShareFolders(ownerPubkey, dbKeySig.value);
}

// Этап 57 — задним числом довыдаёт fileKey файлам, чей create-Op был
// опубликован ДО этого фикса (без fileKey) — иначе другие устройства того же
// владельца никогда не расшифруют файл, даже с уже видимой структурой дерева.
// republish ТОГО ЖЕ create-Op (тот же id) — applyOp уже идемпотентен на
// повторный create с существующим id ("идемпотентный повтор", tree.js),
// поэтому строим объект операции напрямую (не через createFile из ops.js —
// тот отклонит с PreconditionError NAME_TAKEN, имя уже занято этим же узлом),
// тот же приём, что save-to-own.js. Вызывается из initFiles сразу после
// rebuildFilesLog — та же ленивая активация, что весь раздел "Файлы".
export async function backfillOwnFileKeys(ownerPubkey, privKey, publish) {
	const unannounced = await listUnannouncedFileKeys(ownerPubkey, dbKeySig.value);
	let count = 0;
	for (const { digest, fileKey } of unannounced) {
		const node = Array.from(treeState.value.nodes.values()).find((n) => n.kind === "file" && n.blob === digest);
		if (!node) continue; // файл не найден локально — пропустить, не бросать
		const op = {
			type: "create",
			id: node.id,
			kind: "file",
			blob: digest,
			parentId: node.par.value,
			name: node.name.value,
			origin: node.origin.value,
			label: await label(),
			fileKey: bytesToHex(fileKey),
			...carriedTimes(node),
		};
		try {
			const event = buildFilesLogEvent(privKey, [op]);
			const result = await publish(event);
			if (result.ok) {
				await markFileKeyAnnounced(ownerPubkey, digest);
				count++;
			}
			// иначе — best-effort, попробуем на следующем connect(), не бросаем
		} catch {
			// сбой для этого файла (relay недоступен и т.п.) — не ронять обработку остальных
		}
	}
	return count;
}

function randomNodeId() {
	return crypto.getRandomValues(new Uint8Array(16)).reduce((acc, b) => acc + b.toString(16).padStart(2, "0"), "n-");
}

export async function createFolder(name) {
	const op = opCreateFolder(treeState.value, currentFolderId.value, name, randomNodeId(), await label(), { addedAt: Date.now() });
	if (op instanceof PreconditionError) return op;
	await applyAndPersist([op]);
	pushUndo(undoStack, [recordCreate(op.id)]);
	canUndo.value = canUndoNow(undoStack);
	return op;
}

// Узел-файл поверх уже загруженного содержимого (content.putStream, И2) —
// сама загрузка (выбор файла с диска, прогресс) — задача И7, здесь только
// связывание готового manifestDigest с деревом. fileKey сохраняется СРАЗУ
// (store.js's saveFileKey, зашифрован dbKey) — без этого файл стал бы
// нерасшифровываем после первой же перезагрузки (найдено при реализации
// миниатюр, задача 3.8 — ключ раньше нигде не персистировался).
// mime — Этап E (CONTRACTS.md "Этап E, ops.js") — денормализуется В МОМЕНТ
// создания, когда вызывающая сторона его и так уже знает (files.jsx's
// upload — file.type), без этого свежезагруженные файлы были бы неотличимы
// от старых "⊥"-узлов и не участвовали в classCount до случайной дозаливки.
// times.modifiedAt — File.lastModified оригинала (только при загрузке с диска);
// addedAt — всегда «сейчас»: элемент попал в Уголок этим вызовом.
export async function createFileEntry(name, blobDigest, fileKey, origin = null, mime = null, times = {}) {
	// Этап 57 — fileKey едет прямо в create-Op (журнал уже NIP-44-самошифрован,
	// провезти секрет внутри безопасно) — announced=true сразу, backfillOwnFileKeys
	// нечего будет довыдавать для файлов, созданных с этого момента.
	const op = opCreateFile(treeState.value, currentFolderId.value, name, randomNodeId(), blobDigest, await label(), origin, bytesToHex(fileKey), mime, { addedAt: Date.now(), modifiedAt: times?.modifiedAt });
	if (op instanceof PreconditionError) return op;
	await saveFileKey(cachedOwnerPubkey, dbKeySig.value, blobDigest, fileKey, true);
	await applyAndPersist([op]);
	pushUndo(undoStack, [recordCreate(op.id)]);
	canUndo.value = canUndoNow(undoStack);
	return op;
}

// Дозаливка mime старому узлу (mime===null) — событийно, вызывается там,
// где манифест и так уже резолвлен (files.jsx's FileThumbnail/openEntry),
// DESIGN.md "Этап E, E1-доп". setMime — монотонная, БЕЗ label; applyAndPersist
// сама решает публиковать ли (best-effort, как остальные мутации).
export async function backfillMime(nodeId, mime) {
	const op = opSetMime(treeState.value, nodeId, mime);
	await applyAndPersist([op]);
}

// Для чтения (миниатюры, будущий плеер И4) — по digest, не по узлу
// (несколько узлов, включая копии, могут ссылаться на один и тот же blob).
export async function getFileKeyFor(digest) {
	return getFileKey(cachedOwnerPubkey, dbKeySig.value, digest);
}

export async function renameNode(id, name) {
	const previousName = treeState.value.nodes.get(id).name.value;
	const op = opRename(treeState.value, id, name, await label());
	if (op instanceof PreconditionError) return op;
	await applyAndPersist([op]);
	pushUndo(undoStack, [recordRename(id, previousName)]);
	canUndo.value = canUndoNow(undoStack);
	return op;
}

export async function moveNode(id, newParentId) {
	const previousParentId = treeState.value.nodes.get(id).par.value;
	const op = opMove(treeState.value, id, newParentId, await label());
	if (op instanceof PreconditionError) return op;
	await applyAndPersist([op]);
	pushUndo(undoStack, [recordMove(id, previousParentId)]);
	canUndo.value = canUndoNow(undoStack);
	return op;
}

export async function removeNode(id) {
	const previousParentId = treeState.value.nodes.get(id).par.value;
	const op = opRemove(treeState.value, id, await label());
	await applyAndPersist([op]);
	pushUndo(undoStack, [recordMove(id, previousParentId)]); // "удалить" = move, отмена — обратный move (§5.6 MATH.md)
	canUndo.value = canUndoNow(undoStack);
}

// Узел уже в корзине или лежит внутри удалённой папки.
function isTrashed(state, node) {
	let cur = node;
	for (let i = 0; i < ASCEND_LIMIT && cur; i++) {
		const parentId = cur.par?.value;
		if (parentId === TRASH_ID) return true;
		if (!parentId || parentId === ROOT_ID) return false;
		cur = state.nodes.get(parentId);
	}
	// Тот же предел, что у домена. Обход не дошёл до корня — считаем,
	// что узел уже в корзине, и не двигаем его второй раз.
	return Boolean(cur);
}

// ТЗ-03: «освободить место» стёрло байты блоба с сервера — записи «Файлов», которые на него
// ссылались, теперь бесполезны (открыть их нельзя), и оставлять их в списке значило бы сбивать
// человека с толку: «удалил в хранилище, а в Файлах осталось». Убираем их в корзину — как
// обычное удаление, но без записи в стек отмены (возвращать нечего, файла нет). Возвращает
// число убранных узлов.
export async function trashNodesForBlobs(hashes) {
	const set = new Set(hashes);
	const state = treeState.value;
	const lbl = await label();
	const ops = [];
	for (const node of state.nodes.values()) {
		if (node.kind !== "file" || !node.blob || !set.has(node.blob)) continue;
		if (isTrashed(state, node)) continue;
		ops.push(opRemove(state, node.id, lbl));
	}
	if (ops.length > 0) await applyAndPersist(ops);
	return ops.length;
}

// «Освободить место» и доли. Возвращает, чем рискуют читатели общих папок:
//   ownCopy  — среди стираемых блобов есть копия, залитая для доли (purpose "share"): у читателей
//              доли файл перестанет открываться;
//   original — стирается оригинал узла, лежащего в общей папке: у уже получивших доступ остаётся
//              их копия, но новым читателям файл не отдать (перезаливка в долю берёт оригинал).
// sharedIds — узлы с прямым грантом (signals/shares.js::sharedNodeIds).
export function shareRiskForBlobs(hashes, sharedIds, shareBlobHashes = new Set()) {
	const set = new Set(hashes);
	const state = treeState.value;
	const ownCopy = hashes.some((h) => shareBlobHashes.has(h));
	let original = false;
	for (const node of state.nodes.values()) {
		if (node.kind !== "file" || !node.blob || !set.has(node.blob) || isTrashed(state, node)) continue;
		let cur = node;
		for (let i = 0; i < 64 && cur; i++) {
			if (sharedIds.has(cur.id)) {
				original = true;
				break;
			}
			const parentId = cur.par?.value;
			if (!parentId || parentId === ROOT_ID) break;
			cur = state.nodes.get(parentId);
		}
		if (original) break;
	}
	return { ownCopy, original };
}

export async function purgeNode(id) {
	const op = opPurge(treeState.value, id);
	await applyAndPersist([op]); // НЕ кладём в undo-стек — purge монотонен, необратим (§5.6 MATH.md)
}

export async function copySelectionHere(nodeIds, destId = currentFolderId.value) {
	const ops = [];
	const createdRootIds = [];
	const dest = destId ?? currentFolderId.value;
	for (const nodeId of nodeIds) {
		const newIds = collectNewIds(treeState.value, nodeId);
		const subtreeOps = opCopy(treeState.value, nodeId, dest, newIds, await label(), Date.now());
		ops.push(...subtreeOps);
		createdRootIds.push(newIds.get(nodeId));
	}
	await applyAndPersist(ops);
	pushUndo(undoStack, createdRootIds.map((id) => recordCreate(id)));
	canUndo.value = canUndoNow(undoStack);
}

// Экспортирована (этап 53 И6, задача 6.7) — mounts.js's saveMountedItemToOwn
// нужен тот же приём генерации новых id для целого поддерева, что copySelectionHere.
export function collectNewIds(S, rootId) {
	const map = new Map();
	for (const { id } of walkLiveNodes(S, [rootId])) map.set(id, randomNodeId());
	return map;
}

export function copySelection(nodeIds) {
	const ids = [...nodeIds];
	if (ids.length === 0) return;
	clipboard.value = copyToClipboard(clipboard.value, ids);
}
export function cutSelection(nodeIds) {
	const ids = [...nodeIds];
	if (ids.length === 0) return;
	clipboard.value = cutToClipboard(clipboard.value, ids);
}
export function cancelSelection() {
	clipboard.value = cancelClipboard(clipboard.value);
}

// Инвариант §4.1 MATH.md: узел из Cut(S), удалённый другой репликой до
// paste — no-op для него, не ошибка (остальные из выделения обрабатываются
// нормально). Проверяем существование (живой узел в ТЕКУЩЕМ дереве) здесь,
// перед конструированием операций.
export async function pasteHere(destId = currentFolderId.value) {
	const c = clipboard.value;
	if (c.state === "empty") return;
	const dest = destId ?? currentFolderId.value;
	const liveIds = c.selection.filter((id) => treeState.value.nodes.get(id) && !treeState.value.nodes.get(id).purged);
	if (c.state === "cut") {
		for (const id of liveIds) {
			await moveNode(id, dest);
		}
	} else if (c.state === "copied") {
		await copySelectionHere(liveIds, dest);
	}
	clipboard.value = pasteClipboard(c);
	selectedIds.value = new Set();
}

export async function undo() {
	if (!canUndoNow(undoStack)) return;
	// popUndo зовёт метку синхронно и не ждёт промис. Тик остаётся в колбэке,
	// запись часов — после него, до применения отмены: иначе initFiles
	// успевает прочитать диск со старым номером.
	let lastCounter;
	const ops = popUndo(undoStack, () => {
		lastCounter = lamportClock.tick();
		return { counter: lastCounter, deviceId: cachedDeviceId };
	});
	if (lastCounter !== undefined) await saveFilesClockValue(cachedOwnerPubkey, lastCounter);
	await applyAndPersist(ops);
	canUndo.value = canUndoNow(undoStack);
}

export function openFolder(id) {
	currentFolderId.value = id;
	selectedIds.value = new Set();
}

// Аппаратный «Назад»: из вложенной папки поднимаемся к родителю, из корня
// дерева — false (дальше решает домашняя страница). Доли «доступно мне»
// здесь не видны: их шаг живёт в состоянии экрана, не в currentFolderId.
export function goUpFilesFolder() {
	const id = currentFolderId.value;
	if (id === ROOT_ID) return false;
	const node = projected.value.nodes.get(id);
	openFolder(node?.parent ?? ROOT_ID);
	return true;
}
