// NAY-71. Узел-ссылка общей папки едет в журнале файлов, а files_mounts — нет.
// На новом устройстве грант создаёт вторую папку с тем же временем доступа.
// Здесь только план: какой узел оставить и какие пустые дубли снять.
// Папку с детьми, с другим временем и чужой mount не трогаем.
import { compareLabels, liveChildrenOf, ROOT_ID, TRASH_ID, LOST_FOUND_ID } from "./tree.js";

const SYSTEM = new Set([ROOT_ID, TRASH_ID, LOST_FOUND_ID]);

export function shareNameBase(name) {
	if (typeof name !== "string") return "";
	const match = /^(.*) \((\d+)\)$/.exec(name);
	return match ? match[1] : name;
}

function labelOf(node) {
	return node?.name?.label ?? { counter: 0, deviceId: "" };
}

function byAge(a, b) {
	const cmp = compareLabels(labelOf(a), labelOf(b));
	if (cmp !== 0) return cmp;
	if (a.id === b.id) return 0;
	return a.id < b.id ? -1 : 1;
}

function isLiveDir(node) {
	return !!node && node.kind === "dir" && !node.purged && !SYSTEM.has(node.id);
}

function childless(tree, id) {
	return liveChildrenOf(tree, id).size === 0;
}

// Папка, которую журнал уже принёс с тем же именем и тем же created_at гранта.
// Своя папка пользователя имеет другое addedAt и сюда не попадает.
export function pickAdoptMountId(tree, { parentId, folderName, sharedAt, mountedIds }) {
	if (!folderName || sharedAt == null || !tree?.nodes) return null;
	const mounted = mountedIds instanceof Set ? mountedIds : new Set(mountedIds ?? []);
	const hits = [];
	for (const node of tree.nodes.values()) {
		if (!isLiveDir(node)) continue;
		if (node.par?.value !== parentId) continue;
		if (node.name?.value !== folderName) continue;
		if (node.addedAt !== sharedAt) continue;
		if (!childless(tree, node.id)) continue;
		if (mounted.has(node.id)) continue;
		hits.push(node);
	}
	if (hits.length === 0) return null;
	hits.sort(byAge);
	return hits[0].id;
}

export function planShareCollapse(tree, mounts) {
	if (!tree?.nodes || !Array.isArray(mounts)) return [];
	const mountByNode = new Map();
	for (const mount of mounts) {
		if (mount?.nodeId) mountByNode.set(mount.nodeId, mount);
	}
	const actions = [];
	const claimed = new Set();
	for (const mount of mounts) {
		if (mount?.sharedAt == null || !mount.nodeId || claimed.has(mount.nodeId)) continue;
		const node = tree.nodes.get(mount.nodeId);
		if (!isLiveDir(node)) continue;
		const base = shareNameBase(node.name?.value);
		if (!base) continue;
		const parentId = node.par?.value;
		const candidates = [];
		for (const other of tree.nodes.values()) {
			if (other.id === node.id || claimed.has(other.id)) continue;
			if (!isLiveDir(other)) continue;
			if (other.par?.value !== parentId) continue;
			if (other.addedAt !== mount.sharedAt) continue;
			if (shareNameBase(other.name?.value) !== base) continue;
			if (!childless(tree, other.id)) continue;
			if (mountByNode.has(other.id)) continue;
			candidates.push(other);
		}
		if (candidates.length === 0 && node.name?.value === base) continue;
		const pool = [node, ...candidates];
		const exact = pool.filter((n) => n.name?.value === base && (childless(tree, n.id) || n.id === node.id));
		if (exact.length === 0) continue;
		exact.sort(byAge);
		const canonical = exact[0];
		const purgeIds = [];
		for (const n of pool) {
			if (n.id === canonical.id) continue;
			if (!childless(tree, n.id)) continue;
			if (mountByNode.has(n.id) && n.id !== mount.nodeId) continue;
			purgeIds.push(n.id);
		}
		if (purgeIds.length === 0 && canonical.id === mount.nodeId) continue;
		actions.push({ mountNodeId: mount.nodeId, keepId: canonical.id, purgeIds });
		claimed.add(mount.nodeId);
		claimed.add(canonical.id);
		for (const id of purgeIds) claimed.add(id);
	}
	return actions;
}
