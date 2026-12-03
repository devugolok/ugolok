// Раздел «Общие» экрана «Файлы» (вариант Б): за одной кнопкой в шапке — две вкладки.
//  «Мне»      — папки, которыми поделились со мной: настоящее имя, «от ник · N объектов · дата».
//  «Я делюсь» — мои папки, открытые другим: кто видит и с какого числа; нажатие — лист «Доступ».
// Главный экран «Файлов» по высоте не меняется; содержимое доли — MountFolder (mounts-view.jsx).
import { useEffect } from "preact/hooks";
import { activeMounts, mountProjections, ensureMountProjection } from "../signals/mounts.js";
import { projected } from "../signals/files.js";
import { shareGrantees, mySharesList } from "../signals/shares.js";
import { profiles } from "../signals/contacts.js";
import { mountListLabel, mountSharedAt } from "../mount-label.js";
import { granteeNames, displayName, mountRootCount } from "../shared-hub-model.js";
import { formatFileDate } from "../format-until.js";
import { joinMeta } from "../../domain/files/file-meta.js";
import Avatar from "./avatar.jsx";
import ActionsMenu from "./actions-menu.jsx";
import IconFolder from "../icons/folder.jsx";
import IconPeople from "../icons/people.jsx";
import IconChevronRight from "../icons/chevron-right.jsx";
import IconTrash from "../icons/trash.jsx";
import { t, tPlural, currentLocale } from "../signals/i18n.js";

// Иконка папки со значком «люди» в углу — общая папка (и в «Моих файлах», и здесь).
export function SharedFolderIcon({ received = false }) {
	return (
		<span class="folder-badge">
			<IconFolder aria-hidden="true" class="icon file-row-icon" />
			<span class={"folder-badge__mark" + (received ? " folder-badge__mark--received" : "")} aria-hidden="true">
				<IconPeople />
			</span>
		</span>
	);
}

export function SharedTabs({ tab, onTab, tabsId }) {
	const toMe = activeMounts.value.length;
	const iShare = mySharesList(shareGrantees.value, projected.value.nodes).length;
	return (
		<div class="tabs tabs--fill" role="tablist" aria-label={t("files.sharedTabsAria")}>
			<button type="button" id={`${tabsId}-me`} class="tab" role="tab" aria-selected={tab === "me"} aria-controls={`${tabsId}-panel`} onClick={() => onTab("me")}>
				{t("files.sharedTabToMe")} <span class="slice__n">{toMe}</span>
			</button>
			<button type="button" id={`${tabsId}-mine`} class="tab" role="tab" aria-selected={tab === "mine"} aria-controls={`${tabsId}-panel`} onClick={() => onTab("mine")}>
				{t("files.sharedTabIShare")} <span class="slice__n">{iShare}</span>
			</button>
		</div>
	);
}

function ReceivedList({ ownerPubkey, openMountView, handleUnmountShare }) {
	const mounts = activeMounts.value;
	// Число объектов в корне доли — из её проекции; проекции грузятся лениво, здесь подтягиваем все разом
	// (долей у человека единицы, состояние — локальная IndexedDB, без сети).
	useEffect(() => {
		for (const m of mounts) if (!mountProjections.value.has(m.mountId)) ensureMountProjection(ownerPubkey, m.mountId).catch(() => {});
	}, [ownerPubkey, mounts]);
	if (mounts.length === 0) return <p class="t-hint">{t("files.noSharedWithYou")}</p>;
	return (
		<table class="file-table">
			<tbody>
				{mounts.map((m) => {
					const { title: name, sharer } = mountListLabel(m, projected.value.nodes, profiles.value);
					const sharedAt = mountSharedAt(m, projected.value.nodes);
					const R = mountProjections.value.get(m.mountId);
					const count = mountRootCount(R);
					const meta = joinMeta([sharer ? t("files.receivedFrom", { name: sharer }) : "", count !== null ? tPlural("files.objectCount", count) : "", sharedAt !== null ? formatFileDate(sharedAt, currentLocale.value) : ""]);
					return (
						<tr key={m.mountId} class="file-row">
							<td class="file-table__icon">
								<SharedFolderIcon received />
							</td>
							<td>
								<button type="button" class="file-row-name" title={name} onClick={() => openMountView(m.mountId)}>
									<span class="file-row-title">{name}</span>
									{meta && <small class="file-row-status">{meta}</small>}
								</button>
							</td>
							<td class="file-table__actions">
								<ActionsMenu label={t("files.rowActionsAria", { name })}>
									<button type="button" onClick={() => openMountView(m.mountId)}>
										<IconChevronRight /> {t("files.openButton")}
									</button>
									<button type="button" class="danger" onClick={() => handleUnmountShare(m.mountId)}>
										<IconTrash /> {t("files.unmountButton")}
									</button>
								</ActionsMenu>
							</td>
						</tr>
					);
				})}
			</tbody>
		</table>
	);
}

function MySharesList({ openAccess }) {
	const items = mySharesList(shareGrantees.value, projected.value.nodes);
	if (items.length === 0) return <p class="t-hint">{t("files.iShareEmpty")}</p>;
	return (
		<table class="file-table">
			<tbody>
				{items.map((it) => {
					const people = granteeNames(it.grantees, profiles.value);
					return (
						<tr key={it.nodeId} class="file-row">
							<td class="file-table__icon">
								<SharedFolderIcon />
							</td>
							<td>
								<button type="button" class="file-row-name" title={it.name} onClick={() => openAccess(it.nodeId)}>
									<span class="file-row-title">{it.name}</span>
									<small class="file-row-status shared-people">
										<span class="avatar-stack" aria-hidden="true">
											{it.grantees.slice(0, 3).map((g) => (
												<Avatar key={g.pubkey} src={profiles.value[g.pubkey]?.picture} name={displayName(g.pubkey, profiles.value)} size="xs" />
											))}
										</span>
										{joinMeta([people, it.since !== null ? t("files.sharedSince", { date: formatFileDate(it.since, currentLocale.value) }) : ""])}
									</small>
								</button>
							</td>
							<td class="file-table__actions">
								<button type="button" class="icon-btn" onClick={() => openAccess(it.nodeId)} aria-label={t("files.accessSheetTitle", { name: it.name })} title={t("files.accessSheetTitle", { name: it.name })}>
									<IconChevronRight />
								</button>
							</td>
						</tr>
					);
				})}
			</tbody>
		</table>
	);
}

export default function SharedHub({ tab, tabsId, ownerPubkey, openMountView, handleUnmountShare, openAccess }) {
	return (
		<div id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={tab === "me" ? `${tabsId}-me` : `${tabsId}-mine`}>
			{tab === "me" ? <ReceivedList ownerPubkey={ownerPubkey} openMountView={openMountView} handleUnmountShare={handleUnmountShare} /> : <MySharesList openAccess={openAccess} />}
		</div>
	);
}
