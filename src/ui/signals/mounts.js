// Мост между domain/files/mount.js и UI — сторона ПОЛУЧАТЕЛЯ доли (CONTRACTS.md,
// этап 53 И6, задача 6.7). Узел-ссылка смонтированной доли — ОБЫЧНАЯ операция
// над ТЕМ ЖЕ деревом, что files.js (CONTRACTS.md 6.3) — переиспользует
// files.js's label()/applyAndPersist() (экспортированы специально для этого),
// а не заводит второй независимый Лампорт-счётчик/публикацию (два независимых
// счётчика ОДНОГО дерева разошлись бы — JS однопоточен, единый lamportClock
// в files.js гарантирует, что ЛЮБЫЕ "параллельные" вызовы label() сериализуются
// на разные counter, откуда бы их ни звали).
import { signal, computed } from "@preact/signals";
import { db } from "../../core/store/database.js";
import { treeState, label as filesLabel, applyAndPersist, collectNewIds, ensureFilesTreeLoaded } from "./files.js";
import { decryptShareGrant, shareGrantFolderName } from "../../core/crypto/share-key.js";
import { mount, applyMountSubtreeEvent, unmount, resolveMountFileKey } from "../../domain/files/mount.js";
import { saveToOwn } from "../../domain/files/save-to-own.js";
import { listMounts, loadMountState, saveMount, saveMountKey, deleteMount, getAllMountKeys, deleteAllMountKeys, saveMountState, deleteMountState, saveMountFileMeta, deleteMountFileMeta, shareRevokedThrough, rememberShareRevocation } from "../../domain/files/store.js";
import { ROOT_ID, project, createInitialState } from "../../domain/files/tree.js";
import { purge } from "../../domain/files/ops.js";
import { validTime } from "../../domain/files/node-times.js";
import { pickAdoptMountId, planShareCollapse } from "../../domain/files/mount-collapse.js";

export const activeMounts = signal([]); // [{mountId, ownerPubkey, rootId, currentVersion, sharedAt}]

// Снимок папки публикуется ДО гранта. Если подписка #h ещё жива после отзыва,
// события приходят раньше, чем доля снова смонтирована, и раньше выбрасывались:
// папка появлялась пустой, файлы — только после перезапуска. Держим их до гранта.
const earlySubtreeEvents = new Map();
const EARLY_SUBTREE_CAP = 40;
export const mountProjections = signal(new Map()); // mountId -> project(mountState): все доли сразу (initMounts), свежая по каждому входящему событию

// Живой прогон 0.0.27 (прод, 2026-10-21): новый файл в полученной папке не появлялся при повторном
// открытии, а число объектов у папки-ссылки в «Моих файлах» было «0». Две причины на стороне получателя:
//  1) входящее событие доли пересчитывало проекцию, только если доля уже открыта, — счётчики и списки
//     остальных мест жили устаревшим снимком;
//  2) открытие доли (ensureMountProjection) читает состояние из IndexedDB асинхронно — если событие
//     доли успевало примениться ПОСЛЕ чтения, но ДО записи в сигнал, открытие затирало свежую проекцию
//     старой (тот самый «переоткрыл — по-прежнему старый список»).
// Счётчик поколений на долю: запись из базы не перебивает проекцию, которую за это время обновило событие.
const projectionGeneration = new Map(); // mountId -> число записей проекции
function setMountProjection(mountId, R) {
	projectionGeneration.set(mountId, (projectionGeneration.get(mountId) ?? 0) + 1);
	mountProjections.value = new Map(mountProjections.value).set(mountId, R);
}

// rootId'ы, на которые transport.js подписывается по тегу #h (FILE_SUBTREE_OP_KIND) —
// тот же паттерн, что channels' topics (refreshChannelContentSubscription).
export const activeMountRootIds = computed(() => activeMounts.value.map((m) => m.rootId));

function randomNodeId() {
	return crypto.getRandomValues(new Uint8Array(16)).reduce((acc, b) => acc + b.toString(16).padStart(2, "0"), "n-");
}

// Читает уже существующие files_mounts — вызывается РАНО (при connect(),
// НЕ при открытии экрана "Файлы": в отличие от rebuildFilesLog, входящие
// доли обрабатываются постоянным подписчиком, активным независимо от
// экрана — activeMounts обязан быть заполнен ДО первой подписки на #h).
export async function initMounts(recipientPubkey, dbKey) {
	const rows = await listMounts(recipientPubkey, dbKey);
	const live = [];
	for (const r of rows) {
		const floor = await shareRevokedThrough(recipientPubkey, r.owner, r.rootId);
		// Слух отзыва мог прийти в щель между чтением строк и этой записью
		// (подписка на конверты стартует раньше). Папку с версией не новее отзыва не поднимаем.
		if (r.currentVersion <= floor) {
			await unmountShare(recipientPubkey, dbKey, r.nodeId);
			continue;
		}
		live.push(r);
	}
	activeMounts.value = live.map((r) => ({ mountId: r.nodeId, ownerPubkey: r.owner, rootId: r.rootId, currentVersion: r.currentVersion, sharedAt: r.sharedAt ?? null }));
	// Проекции всех долей сразу (долей единицы, состояние — локальная IndexedDB): число объектов у
	// папки-ссылки в «Моих файлах» и вкладка «Мне» видят одно и то же с первого кадра.
	await Promise.all(activeMounts.value.map((m) => ensureMountProjection(recipientPubkey, m.mountId).catch(() => {})));
}

// Входящий FILE_SHARE_GRANT_KIND (грант владельца доли, тег #p=я). Идемпотентно:
// (owner, rootId) уже среди activeMounts -> no-op (redelivery/переподписка —
// тот же принцип, что isNewEvent в transport.js, только на уровне домена, не
// событий: повторный ГРАНТ той же доли — обычный случай при share() на нового
// СОВМЕСТНОГО читателя, не должен создавать ВТОРОЙ узел-ссылку).
export async function handleIncomingShareGrant(recipientPubkey, recipientPrivKey, dbKey, grantEvent, defaultName) {
	const ownerPubkey = grantEvent.pubkey;
	let decrypted;
	try {
		decrypted = decryptShareGrant(grantEvent.content, recipientPrivKey, ownerPubkey);
	} catch {
		return; // не мой грант / повреждён — рутинный случай relay-потока
	}
	// Старый грант на relay не воскрешает отозванную долю. Версия новее отзыва —
	// это повторная выдача, её монтируем как обычно.
	const revokedThrough = await shareRevokedThrough(recipientPubkey, ownerPubkey, decrypted.nodeId);
	if (Number.isInteger(decrypted.version) && decrypted.version <= revokedThrough) return null;

	// Грант приходит из connect(), экран «Файлы» в этой сессии мог не открываться.
	// treeState тогда — пустой начальный снимок, и saveTreeState стёр бы чужие узлы.
	await ensureFilesTreeLoaded(recipientPubkey);

	const rows = await listMounts(recipientPubkey, dbKey);
	const row = rows.find((r) => r.owner === ownerPubkey && r.rootId === decrypted.nodeId);
	const inMemory = activeMounts.value.find((m) => m.ownerPubkey === ownerPubkey && m.rootId === decrypted.nodeId);
	const existing = inMemory ?? (row ? { mountId: row.nodeId, ownerPubkey, rootId: decrypted.nodeId, currentVersion: row.currentVersion, sharedAt: row.sharedAt ?? null } : null);
	if (existing) {
		// Ротация из-за отзыва другого читателя: новый грант несёт следующую версию ключа.
		// Раньше такой грант выбрасывался, и оставшийся читатель не видел новые файлы.
		if (Number.isInteger(decrypted.version) && decrypted.version > existing.currentVersion && typeof decrypted.subtreeKey === "string") {
			await saveMountKey(recipientPubkey, existing.mountId, decrypted.version, decrypted.subtreeKey, dbKey);
			await saveMount(recipientPubkey, existing.mountId, ownerPubkey, decrypted.nodeId, decrypted.version, dbKey, existing.sharedAt ?? null);
			existing.currentVersion = decrypted.version;
		}
		if (!activeMounts.value.some((m) => m.mountId === existing.mountId)) {
			activeMounts.value = [...activeMounts.value, existing];
		} else {
			activeMounts.value = activeMounts.value.map((m) => (m.mountId === existing.mountId ? { ...m, currentVersion: existing.currentVersion } : m));
		}
		await collapseDuplicateShareFolders(recipientPubkey, dbKey);
		return null;
	}

	const sharedAt = validTime((grantEvent.created_at ?? 0) * 1000);
	const baseName = shareGrantFolderName(decrypted) || defaultName;
	const adoptId = pickAdoptMountId(treeState.value, {
		parentId: ROOT_ID,
		folderName: baseName,
		sharedAt,
		mountedIds: new Set(rows.map((r) => r.nodeId)),
	});
	if (adoptId) {
		await saveMount(recipientPubkey, adoptId, ownerPubkey, decrypted.nodeId, decrypted.version, dbKey, sharedAt);
		await saveMountKey(recipientPubkey, adoptId, decrypted.version, decrypted.subtreeKey, dbKey);
		const state = await loadMountState(recipientPubkey, adoptId);
		if (state.nodes.size === 0) await saveMountState(recipientPubkey, adoptId, createInitialState());
		activeMounts.value = [...activeMounts.value, { mountId: adoptId, ownerPubkey, rootId: decrypted.nodeId, currentVersion: decrypted.version, sharedAt }];
		await ensureMountProjection(recipientPubkey, adoptId).catch(() => {});
		await replayEarlySubtreeEvents(recipientPubkey, dbKey, decrypted.nodeId);
		await collapseDuplicateShareFolders(recipientPubkey, dbKey);
		// Папка уже была в дереве — это не новая доля, тост не нужен.
		return null;
	}

	const newMountId = randomNodeId();
	let name = baseName;
	let result;
	for (let attempt = 1; attempt <= 5; attempt++) {
		result = await mount(recipientPubkey, recipientPrivKey, dbKey, treeState.value, grantEvent, ROOT_ID, name, newMountId, await filesLabel(recipientPubkey));
		if (!(result instanceof Error)) break;
		name = `${baseName} (${attempt + 1})`;
	}
	if (result instanceof Error) return null; // маловероятная затяжная коллизия имён — не бросаем, рутинный no-op

	await applyAndPersist([result.op], recipientPubkey);
	activeMounts.value = [...activeMounts.value, { mountId: result.mountId, ownerPubkey: result.ownerPubkey, rootId: result.rootId, currentVersion: result.version, sharedAt: result.sharedAt ?? null }];
	await ensureMountProjection(recipientPubkey, result.mountId).catch(() => {});
	await replayEarlySubtreeEvents(recipientPubkey, dbKey, decrypted.nodeId);
	await collapseDuplicateShareFolders(recipientPubkey, dbKey);
	// Новая доля (не повтор): вызывающий сообщает о ней человеку (share-notify.js).
	return { mounted: true, mountId: result.mountId, ownerPubkey, name };
}

// Метаданные доли (ключ, состояние, картинки) переезжают на канонический узел.
// unmount() не зовём: он стирает долю по id, а нам нужно только сменить узел.
async function rebindMount(ownerPubkey, dbKey, fromId, toId) {
	const row = (await listMounts(ownerPubkey, dbKey)).find((r) => r.nodeId === fromId);
	if (!row || fromId === toId) return;
	const keys = await getAllMountKeys(ownerPubkey, fromId, dbKey);
	const state = await loadMountState(ownerPubkey, fromId);
	const metas = await db.table("files_mount_file_meta").where("[ownerPubkey+mountId]").equals([ownerPubkey, fromId]).toArray();
	await saveMount(ownerPubkey, toId, row.owner, row.rootId, row.currentVersion, dbKey, row.sharedAt ?? null);
	for (const [version, subtreeKey] of Object.entries(keys)) {
		await saveMountKey(ownerPubkey, toId, Number(version), subtreeKey, dbKey);
	}
	await saveMountState(ownerPubkey, toId, state.nodes.size === 0 ? createInitialState() : state);
	for (const meta of metas) {
		await saveMountFileMeta(ownerPubkey, toId, meta.id, meta.plaintextDigest, meta.version, meta.servers);
	}
	await deleteMount(ownerPubkey, fromId);
	await deleteAllMountKeys(ownerPubkey, fromId);
	await deleteMountState(ownerPubkey, fromId);
	await deleteMountFileMeta(ownerPubkey, fromId);
	activeMounts.value = activeMounts.value.map((m) => (m.mountId === fromId ? { ...m, mountId: toId } : m));
	if (mountProjections.value.has(fromId)) {
		const next = new Map(mountProjections.value);
		next.set(toId, next.get(fromId));
		next.delete(fromId);
		mountProjections.value = next;
		projectionGeneration.set(toId, projectionGeneration.get(fromId) ?? 0);
		projectionGeneration.delete(fromId);
	}
}

// После гранта и после свёртки журнала файлов: оставить старшую папку с точным
// именем и снять пустой дубль. Повторный вызов ничего не меняет.
export async function collapseDuplicateShareFolders(ownerPubkey, dbKey) {
	await ensureFilesTreeLoaded(ownerPubkey);
	const mounts = await listMounts(ownerPubkey, dbKey);
	const actions = planShareCollapse(
		treeState.value,
		mounts.map((m) => ({ nodeId: m.nodeId, sharedAt: m.sharedAt ?? null })),
	);
	for (const action of actions) {
		if (action.keepId !== action.mountNodeId) await rebindMount(ownerPubkey, dbKey, action.mountNodeId, action.keepId);
		const ops = action.purgeIds.map((id) => purge(treeState.value, id));
		if (ops.length > 0) await applyAndPersist(ops, ownerPubkey);
	}
}

// Входящий FILE_SUBTREE_OP_KIND, маршрутизация по тегу #h -> mountId (может
// быть НЕСКОЛЬКО активных долей одновременно — событие относится к ровно
// одной, по rootId). Проекция пересчитывается ВСЕГДА (не только у открытой
// доли): её читают и открытая доля, и вкладка «Мне», и число объектов у
// папки-ссылки в «Моих файлах» — все обновляются сами, без перехода по экранам.
export async function handleIncomingSubtreeEvent(recipientPubkey, dbKey, event) {
	const rootId = event.tags.find((t) => t[0] === "h")?.[1];
	const mountEntry = activeMounts.value.find((m) => m.rootId === rootId);
	if (!mountEntry) {
		if (!rootId) return;
		const buf = earlySubtreeEvents.get(rootId) ?? [];
		buf.push(event);
		if (buf.length > EARLY_SUBTREE_CAP) buf.shift();
		earlySubtreeEvents.set(rootId, buf);
		return;
	}

	const S = await applyMountSubtreeEvent(recipientPubkey, dbKey, mountEntry.mountId, event);
	if (S === null) return;
	setMountProjection(mountEntry.mountId, project(S));
}

async function replayEarlySubtreeEvents(recipientPubkey, dbKey, rootId) {
	const buf = earlySubtreeEvents.get(rootId);
	if (!buf?.length) return;
	earlySubtreeEvents.delete(rootId);
	for (const event of buf) {
		await handleIncomingSubtreeEvent(recipientPubkey, dbKey, event);
	}
}

// Подгружает/пересчитывает проекцию доли по требованию (открытие раздела
// "Полученные доли" в UI) — Mount.state не держится в памяти постоянно,
// читается из IndexedDB (доли малы по конструкции, ALGO.MD).
// load — чтение состояния доли (подменяется в тестах, чтобы воспроизвести гонку с событием).
export async function ensureMountProjection(recipientPubkey, mountId, { load = loadMountState } = {}) {
	const generation = projectionGeneration.get(mountId) ?? 0;
	const S = await load(recipientPubkey, mountId);
	// Пока читали базу, входящее событие уже положило более свежую проекцию — её не трогаем.
	if ((projectionGeneration.get(mountId) ?? 0) !== generation) return;
	setMountProjection(mountId, project(S));
}

// "Сохранить себе" (6.6) — resolveFileKey подставлен ЗДЕСЬ, готовым
// resolveMountFileKey (6.6b), UI не занимается криптографией напрямую.
// Результат — Op[] применяется К СВОЕМУ дереву получателя (files.js),
// destParentId — узел В ЭТОМ дереве (обычно currentFolderId.value).
export async function saveMountedItemToOwn(recipientPubkey, dbKey, mountId, nodeId, destParentId, opts) {
	const mountState = await loadMountState(recipientPubkey, mountId);
	const newIds = collectNewIds(mountState, nodeId);
	const resolveFileKey = (node) => resolveMountFileKey(recipientPubkey, dbKey, mountId, node.id);
	const ops = await saveToOwn(recipientPubkey, dbKey, mountState, nodeId, treeState.value, destParentId, newIds, resolveFileKey, await filesLabel(recipientPubkey), opts);
	await applyAndPersist(ops, recipientPubkey);
	return ops;
}

// Входящий слух отзыва (FILE_SHARE_REVOKE_KIND). rumor.pubkey уже проверен
// unwrap'ом. Версия в слухе — последняя, которую человек получал. Более новый
// грант (доступ выдали снова) не сносим. Отметку пишем даже если папки в базе
// ещё нет: грант с relay придёт следом и не должен создать её заново.
export async function applyIncomingShareRevoke(recipientPubkey, dbKey, rumor) {
	let payload;
	try {
		payload = JSON.parse(rumor.content);
	} catch {
		return;
	}
	const nodeId = payload?.nodeId;
	const version = payload?.version;
	if (typeof nodeId !== "string" || !nodeId || !Number.isInteger(version) || version < 1) return;
	if (typeof rumor.pubkey !== "string" || !rumor.pubkey) return;

	await rememberShareRevocation(recipientPubkey, rumor.pubkey, nodeId, version);
	const rows = await listMounts(recipientPubkey, dbKey);
	const row = rows.find((r) => r.owner === rumor.pubkey && r.rootId === nodeId);
	if (!row || row.currentVersion > version) return;
	await unmountShare(recipientPubkey, dbKey, row.nodeId);
}

// Размонтирование — purge узла-ссылки В СВОЁМ дереве (через ту же
// applyAndPersist, что любая другая операция) + удаление служебных таблиц
// доли (mount.js's unmount, вызвана ради storage-cleanup — её собственный
// purge поверх уже purged-узла идемпотентен, безопасное дублирование).
export async function unmountShare(recipientPubkey, dbKey, mountId) {
	await ensureFilesTreeLoaded(recipientPubkey);
	const op = purge(treeState.value, mountId);
	await applyAndPersist([op], recipientPubkey);
	await unmount(recipientPubkey, dbKey, treeState.value, mountId);

	const dropped = activeMounts.value.find((m) => m.mountId === mountId);
	if (dropped?.rootId) earlySubtreeEvents.delete(dropped.rootId);
	activeMounts.value = activeMounts.value.filter((m) => m.mountId !== mountId);
	const next = new Map(mountProjections.value);
	next.delete(mountId);
	projectionGeneration.delete(mountId);
	mountProjections.value = next;
}
