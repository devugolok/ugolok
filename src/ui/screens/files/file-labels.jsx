// Подписи строк и плиток «Файлов»: размер/статус, дата добавления, мета под именем, подпись общей папки.
import { useState, useEffect } from "preact/hooks";
import { projected } from "../../signals/files.js";
import { shareGrantees } from "../../signals/shares.js";
import { granteeNames, displayName, mountForNode, folderObjectCount } from "../../shared-hub-model.js";
import { activeMounts, mountProjections } from "../../signals/mounts.js";
import { profiles } from "../../signals/contacts.js";
import { getManifest } from "../../../domain/files/content.js";
import { freedDigests, uploadedAtByHash } from "../../signals/uploads.js";
import { formatFileDate } from "../../format-until.js";
import { entryAddedAt } from "../../file-dates.js";
import { formatFileSize } from "../../components/attachment-view.jsx";
import { fileExtLabel, joinMeta, liveChildCount } from "../../../domain/files/file-meta.js";
import { getCachedManifest, putCachedManifest } from "../../../domain/files/store.js";
import IconPeople from "../../icons/people.jsx";
import { t, tPlural, currentLocale } from "../../signals/i18n.js";
import { uploadTarget } from "../../../domain/files/servers.js";

// Своя папка — живые дети в своём дереве; папка-ссылка на полученную долю — объекты в корне доли.
function dirObjectCount(entryId) {
	return folderObjectCount(entryId, projected.value.children, activeMounts.value, mountProjections.value, liveChildCount);
}

// Ячейка «Размер» таблицы: для папки — число элементов, для файла — размер из манифеста; статус
// «ремонта» и пометка «удалён с сервера» (ТЗ-03) показываются вместо размера, как и в плитках.
export function FileSizeCell({ entry, size }) {
	if (entry.kind === "file" && entry.blob && freedDigests.value.has(entry.blob)) {
		return (
			<small class="file-row-status" title={t("files.freedFromServer")} style={{ color: "var(--warn-ink, var(--muted))" }}>
				{t("files.freedFromServer")}
			</small>
		);
	}
	if (STATUS_LABEL_KEYS[entry.status]) {
		return (
			<small class="file-row-status" title={t(STATUS_LABEL_KEYS[entry.status])}>
				{t(STATUS_LABEL_KEYS[entry.status])}
			</small>
		);
	}
	if (entry.kind === "dir") {
		const n = dirObjectCount(entry.id);
		return <small class="file-row-status">{n !== null ? tPlural("files.objectCount", n) : ""}</small>;
	}
	return <small class="file-row-status">{size != null ? formatFileSize(size) : ""}</small>;
}

// «Добавлен» (addedAt узла; у старых файлов — журнал загрузок), папки тоже.
export function fileDateLabel(entry) {
	const at = entryAddedAt(entry, uploadedAtByHash.value);
	return at === null ? "" : formatFileDate(at, currentLocale.value);
}

export function FileMetaLabel({ entry, ownerPubkey, class: cls }) {
	const [size, setSize] = useState(null);
	useEffect(() => {
		if (entry.kind !== "file" || !entry.blob) return;
		let cancelled = false;
		(async () => {
			let m = await getCachedManifest(ownerPubkey, entry.blob);
			if (!m) {
				try {
					m = await getManifest(entry.blob, { serverUrl: uploadTarget() });
					if (m) await putCachedManifest(ownerPubkey, entry.blob, m);
				} catch {
					return;
				}
			}
			if (!cancelled && m?.size != null) setSize(m.size);
		})();
		return () => {
			cancelled = true;
		};
	}, [entry.blob, entry.kind, ownerPubkey]);

	// ТЗ-03: байты стёрты с сервера («освободить место») — узел остался, но не откроется.
	if (entry.kind === "file" && entry.blob && freedDigests.value.has(entry.blob)) {
		return (
			<small class={cls} style={{ color: "var(--warn-ink, var(--muted))" }}>
				{t("files.freedFromServer")}
			</small>
		);
	}
	if (STATUS_LABEL_KEYS[entry.status]) {
		return <small class={cls}>{t(STATUS_LABEL_KEYS[entry.status])}</small>;
	}
	if (entry.kind === "dir") {
		const n = dirObjectCount(entry.id);
		return n !== null ? <small class={cls}>{tPlural("files.objectCount", n)}</small> : null;
	}
	const text = joinMeta([fileExtLabel(entry.displayName), size != null ? formatFileSize(size) : "", fileDateLabel(entry)]);
	if (!text) return null;
	return <small class={cls}>{text}</small>;
}

// "Ремонт" (project(), tree.js) сделал что-то за пользователя молча —
// показываем факт, не только результат (MATH.md §12.3: решение принято —
// показывать, данные для этого уже есть в поле status бесплатно).
const STATUS_LABEL_KEYS = {
	repaired: "files.status.repaired",
	orphaned: "files.status.orphaned",
	renamed: "files.status.renamed",
};


// Подпись под именем папки в «Моих файлах» (вариант Б): «👥 naysy, andrei» у своей общей папки — кнопка,
// открывает лист «Доступ»; «от ник» у папки-ссылки на полученную долю. На широком экране то же самое
// показывает колонка «Доступ», подпись там скрыта (как и строка file-row-sub).
export function ShareCaption({ entry, onOpenAccess }) {
	if (entry.kind !== "dir") return null;
	const rows = shareGrantees.value.get(entry.id);
	if (rows?.length) {
		return (
			<button type="button" class="file-row-share file-row-share--inline" onClick={() => onOpenAccess(entry.id)} aria-label={t("files.accessSheetTitle", { name: entry.displayName })}>
				<IconPeople aria-hidden="true" /> {granteeNames(rows, profiles.value)}
			</button>
		);
	}
	const mount = mountForNode(activeMounts.value, entry.id);
	if (mount) {
		return (
			<small class="file-row-share file-row-share--received">
				<IconPeople aria-hidden="true" /> {t("files.receivedFrom", { name: displayName(mount.ownerPubkey, profiles.value) })}
			</small>
		);
	}
	return null;
}
