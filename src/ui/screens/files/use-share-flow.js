import { useState } from "preact/hooks";
import { privKeySig } from "../../signals/auth.js";
import { publish } from "../../signals/transport.js";
import { projected } from "../../signals/files.js";
import { shareFolder, revokeAccess, closeAccessForAll, resyncShareFolder } from "../../signals/shares.js";
import { dbKeySig } from "../../signals/auth.js";
import { t, errorMessage as translateErrorMessage } from "../../signals/i18n.js";
import { uploadTarget } from "../../../domain/files/servers.js";

// Выдача доступа к папке: диалог «Поделиться» и лист «Доступ» (кто видит папку, убрать, досинхронизировать,
// закрыть всем). Состояние и действия — здесь, экран «Файлов» только открывает их и рисует ShareFlowDialogs.
export function useShareFlow(ownerPubkey) {
	const [shareDialogTarget, setShareDialogTarget] = useState(null); // nodeId папки
	const [shareSelectedPubkeys, setShareSelectedPubkeys] = useState(() => new Set());
	const [shareBusy, setShareBusy] = useState(false);
	const [shareProgress, setShareProgress] = useState(null); // {done, total, name, fraction} — копирование файлов для читателей
	const [shareError, setShareError] = useState("");
	const [accessPanelTarget, setAccessPanelTarget] = useState(null); // nodeId папки (лист «Доступ»)
	const [accessBusy, setAccessBusy] = useState(false);

	function openShareDialog(nodeId) {
		setShareDialogTarget(nodeId);
		setShareSelectedPubkeys(new Set());
		setShareError("");
	}

	function toggleShareRecipient(pubkey) {
		setShareSelectedPubkeys((prev) => {
			const next = new Set(prev);
			if (next.has(pubkey)) next.delete(pubkey);
			else next.add(pubkey);
			return next;
		});
	}

	async function submitShare() {
		if (shareSelectedPubkeys.size === 0) return;
		setShareBusy(true);
		setShareProgress(null);
		setShareError("");
		try {
			const result = await shareFolder(ownerPubkey, privKeySig.value, dbKeySig.value, shareDialogTarget, [...shareSelectedPubkeys], publish, {
				serverUrl: uploadTarget(),
				privateKey: privKeySig.value,
				onShareProgress: setShareProgress,
			});
			if (result instanceof Error) {
				setShareError(translateErrorMessage(result) || t("files.shareFailedGeneric"));
				return;
			}
			setShareDialogTarget(null);
		} catch (err) {
			// Настоящая причина (квота, отказ relay, сеть), а не всегда «сеть недоступна».
			setShareError(err?.key || err?.message ? translateErrorMessage(err) : t("files.networkUnavailable"));
		} finally {
			setShareBusy(false);
			setShareProgress(null);
		}
	}

	function openAccessPanel(nodeId) {
		setResyncDone(false);
		setShareError("");
		setAccessPanelTarget(nodeId);
	}

	// «Добавить людей» из листа «Доступ»: тот же диалог «Поделиться», уже имеющие доступ отмечены и заблокированы.
	function addPeopleToShare(nodeId) {
		setAccessPanelTarget(null);
		openShareDialog(nodeId);
	}

	async function handleCloseAll(nodeId) {
		const name = projected.value.nodes.get(nodeId)?.displayName ?? "";
		if (!window.confirm(t("files.accessCloseAllConfirm", { name }))) return;
		setAccessBusy(true);
		setShareError("");
		try {
			await closeAccessForAll(ownerPubkey, privKeySig.value, dbKeySig.value, nodeId, publish);
			setAccessPanelTarget(null);
		} catch (err) {
			setShareError(translateErrorMessage(err));
		} finally {
			setAccessBusy(false);
		}
	}

	// Досинхронизация общей папки: показывает ход копирования файлов для читателей (тот же прогресс, что при выдаче доступа).
	const [resyncBusy, setResyncBusy] = useState(false);
	const [resyncDone, setResyncDone] = useState(false);
	async function handleResync(nodeId) {
		setResyncBusy(true);
		setResyncDone(false);
		setShareProgress(null);
		setShareError("");
		try {
			await resyncShareFolder(ownerPubkey, privKeySig.value, dbKeySig.value, nodeId, publish, {
				serverUrl: uploadTarget(),
				privateKey: privKeySig.value,
				onShareProgress: setShareProgress,
			});
			setResyncDone(true);
		} catch (err) {
			setShareError(err?.key || err?.message ? translateErrorMessage(err) : t("files.networkUnavailable"));
		} finally {
			setResyncBusy(false);
			setShareProgress(null);
		}
	}

	async function handleRevoke(nodeId, pubkey, name) {
		if (!window.confirm(t("files.accessRevokeConfirm", { name }))) return;
		setAccessBusy(true);
		setShareError("");
		try {
			await revokeAccess(ownerPubkey, privKeySig.value, dbKeySig.value, nodeId, pubkey, publish);
		} catch (err) {
			setShareError(err?.key || err?.message ? translateErrorMessage(err) : t("files.networkUnavailable"));
		} finally {
			setAccessBusy(false);
		}
	}

	return {
		shareDialogTarget,
		setShareDialogTarget,
		shareSelectedPubkeys,
		shareBusy,
		shareProgress,
		shareError,
		setShareError,
		accessPanelTarget,
		setAccessPanelTarget,
		accessBusy,
		resyncBusy,
		resyncDone,
		setResyncDone,
		openShareDialog,
		toggleShareRecipient,
		submitShare,
		openAccessPanel,
		addPeopleToShare,
		handleCloseAll,
		handleResync,
		handleRevoke,
	};
}
