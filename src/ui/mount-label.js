import { validTime } from "../domain/files/node-times.js";

// Строка доли в «Полученных»: живой тест 2026-10-21 — доля показывалась под ником
// того, кто поделился («naysy»), а не под именем папки. Имя папки уже есть: узел-
// ссылка в своём дереве (mountId) создаётся с именем из гранта (signals/mounts.js).
// Главное — имя папки, второстепенное — от кого; старый грант без имени — как раньше, ник.
export function mountListLabel(mount, nodes, profilesMap) {
	const sharer = profilesMap?.[mount.ownerPubkey]?.name || `${mount.ownerPubkey.slice(0, 16)}…`;
	const folder = nodes?.get?.(mount.mountId)?.displayName?.trim();
	return folder ? { title: folder, sharer } : { title: sharer, sharer: null };
}

// «от ник · дата» в «Полученных»: sharedAt (created_at гранта); у долей, полученных
// до 2026-10-21, — addedAt узла-ссылки, если он есть; иначе даты нет.
export function mountSharedAt(mount, nodes) {
	return validTime(mount?.sharedAt) ?? validTime(nodes?.get?.(mount?.mountId)?.addedAt);
}
