// Раздел «Общие» экрана «Файлы» (вариант Б): чистые помощники без DOM и сети — имена читателей для подписи,
// «новые» полученные папки для бейджа кнопки, поиск доли по папке-ссылке в своём дереве.

import { ROOT_ID, TRASH_ID, LOST_FOUND_ID } from "../domain/files/tree.js";

// «naysy, andrei» / «naysy, andrei +2»: первые max имён, остальные числом. Без профиля — начало ключа.
export function granteeNames(rows, profiles, max = 2) {
	const names = (rows ?? []).map((r) => profiles?.[r.pubkey]?.name || String(r.pubkey ?? "").slice(0, 8)).filter(Boolean);
	if (names.length <= max) return names.join(", ");
	return `${names.slice(0, max).join(", ")} +${names.length - max}`;
}

export function displayName(pubkey, profiles) {
	return profiles?.[pubkey]?.name || String(pubkey ?? "").slice(0, 8);
}

// Сколько полученных папок пользователь ещё не видел во вкладке «Мне» (бейдж на кнопке «Общие»).
export function unseenMountCount(mounts, seenIds) {
	const seen = seenIds instanceof Set ? seenIds : new Set(seenIds ?? []);
	return (mounts ?? []).filter((m) => !seen.has(m.mountId)).length;
}

// Папка-ссылка: mount() создаёт в корне получателя папку с именем доли (её id = mountId). Сама по себе она
// пуста — содержимое живёт в доле, поэтому открытие такой папки ведёт в долю.
export function mountForNode(mounts, nodeId) {
	return (mounts ?? []).find((m) => m.mountId === nodeId) ?? null;
}

const SEEN_KEY = (pubkey) => `ugolok.files.sharedSeen.${pubkey}`;

export function loadSeenMounts(pubkey, storage = globalThis.localStorage) {
	try {
		const raw = storage?.getItem(SEEN_KEY(pubkey));
		const arr = raw ? JSON.parse(raw) : [];
		return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : []);
	} catch {
		return new Set();
	}
}

// Запоминаем только существующие доли: отключённые не копятся в хранилище вечно.
export function saveSeenMounts(pubkey, mounts, storage = globalThis.localStorage) {
	const ids = (mounts ?? []).map((m) => m.mountId);
	try {
		storage?.setItem(SEEN_KEY(pubkey), JSON.stringify(ids));
	} catch {
		// приватный режим / квота — бейдж просто покажется снова
	}
	return new Set(ids);
}

// Объекты в корне доли без технических $trash/$lost+found (их создаёт createInitialState у получателя,
// владелец их не наполняет). Проекции ещё нет — null: число просто не показываем.
export function mountRootCount(R) {
	if (!R?.children?.get) return null;
	return (R.children.get(ROOT_ID) ?? []).filter((id) => id !== TRASH_ID && id !== LOST_FOUND_ID).length;
}

// Число объектов у папки в «Моих файлах». Папка-ссылка на полученную долю в своём дереве пуста (содержимое —
// в доле), поэтому раньше там стояло «0 объектов», хотя во вкладке «Мне» — верное число (живой прогон 0.0.27).
// Для неё считаем, как вкладка «Мне», — по проекции доли; проекции ещё нет — null (число не показываем).
export function folderObjectCount(entryId, ownChildren, mounts, projections, liveChildCount) {
	const mount = mountForNode(mounts, entryId);
	if (mount) return mountRootCount(projections?.get?.(mount.mountId));
	return liveChildCount(ownChildren, entryId);
}
