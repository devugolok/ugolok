// Лист «Доступ» к своей общей папке (раздел «Общие», вариант Б): на телефоне — снизу, на широком экране
// (≥ 64em) — панель справа. Кто видит (с какого числа) и «Убрать» у каждого, «Добавить людей»,
// «Отправить им изменения» (досинхронизация), «Закрыть доступ всем». Подсказка честно говорит главное
// ограничение: уже скачанное у читателей не отнять (MATH.md §6.4).
import { useEffect } from "preact/hooks";
import Avatar from "./avatar.jsx";
import IconFolder from "../icons/folder.jsx";
import IconCross from "../icons/cross.jsx";
import IconPlus from "../icons/plus.jsx";
import IconRepeat from "../icons/repeat.jsx";
import IconEyeSlash from "../icons/eye-slash.jsx";
import { displayName } from "../shared-hub-model.js";
import { formatFileDate } from "../format-until.js";
import { t, currentLocale } from "../signals/i18n.js";

export function ShareProgressLine({ progress }) {
	return (
		<div role="status" class="stack" style={{ "--gap": "var(--space-2xs)" }}>
			<progress max="100" value={progress ? Math.round(progress.fraction * 100) : undefined} style={{ width: "100%" }} />
			<small class="t-hint">
				{progress && progress.total > 0
					? t("files.shareProgress", { done: Math.min(progress.done + (progress.done < progress.total ? 1 : 0), progress.total), total: progress.total, percent: Math.round(progress.fraction * 100), name: progress.name })
					: t("files.shareProgressStart")}
			</small>
		</div>
	);
}

export default function AccessSheet({ folderName, grantees, profiles, busy, onRevoke, onAddPeople, onResync, onCloseAll, resyncBusy, resyncDone, progress, error, onClose }) {
	useEffect(() => {
		function onKey(e) {
			if (e.key === "Escape") onClose();
		}
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);

	const title = t("files.accessSheetTitle", { name: folderName || "" });
	return (
		<div class="sheet-backdrop" onClick={onClose}>
			<section class="sheet" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
				<div class="sheet__grip" aria-hidden="true" />
				<header class="sheet__head">
					<IconFolder aria-hidden="true" />
					<h2 class="sheet__title truncate" style={{ "--lines": 1 }}>
						{title}
					</h2>
					<button type="button" class="icon-btn" onClick={onClose} aria-label={t("common.close")} title={t("common.close")}>
						<IconCross />
					</button>
				</header>
				<p class="t-hint">{t("files.accessNote")}</p>
				{grantees.length === 0 ? (
					<p>{t("files.noAccessGranted")}</p>
				) : (
					<ul role="list" class="sheet__people">
						{grantees.map((g) => {
							const name = displayName(g.pubkey, profiles);
							return (
								<li key={g.pubkey} class="sheet-person">
									<Avatar src={profiles?.[g.pubkey]?.picture} name={name} size="m" />
									<span class="sheet-person__text">
										<span class="truncate" style={{ "--lines": 1 }}>
											{name}
										</span>
										{g.sharedAt && <small class="t-hint">{t("files.sharedSince", { date: formatFileDate(g.sharedAt, currentLocale.value) })}</small>}
									</span>
									<button
										type="button"
										class="icon-btn"
										disabled={busy}
										onClick={() => onRevoke(g.pubkey, name)}
										aria-label={t("files.accessRevokeAria", { name })}
										title={t("files.accessRevokeAria", { name })}
									>
										<IconCross />
									</button>
								</li>
							);
						})}
					</ul>
				)}
				<div class="sheet__actions">
					<button type="button" class="sheet-action" onClick={onAddPeople} disabled={busy}>
						<IconPlus aria-hidden="true" /> {t("files.accessAddPeople")}
					</button>
					{grantees.length > 0 && (
						<button type="button" class="sheet-action" onClick={onResync} disabled={busy || resyncBusy} title={t("files.resyncHint")}>
							<IconRepeat aria-hidden="true" /> {resyncBusy ? t("files.uploading") : t("files.accessSendChanges")}
						</button>
					)}
					{grantees.length > 0 && (
						<button type="button" class="sheet-action sheet-action--danger" onClick={onCloseAll} disabled={busy}>
							<IconEyeSlash aria-hidden="true" /> {t("files.accessCloseAll")}
						</button>
					)}
				</div>
				{resyncBusy && <ShareProgressLine progress={progress} />}
				{resyncDone && <p role="status">{t("files.resyncDone")}</p>}
				{error && (
					<p role="alert" style={{ color: "var(--bad)" }}>
						{error}
					</p>
				)}
			</section>
		</div>
	);
}
