import { projected } from "../../signals/files.js";
import { shareGrantees } from "../../signals/shares.js";
import AccessSheet from "../../components/access-sheet.jsx";
import { profiles } from "../../signals/contacts.js";
import ShareDialog from "./share-dialog.jsx";

// Диалоги выдачи доступа поверх «Файлов» (состояние — useShareFlow).
export default function ShareFlowDialogs({ flow }) {
	const {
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
		toggleShareRecipient,
		submitShare,
		addPeopleToShare,
		handleCloseAll,
		handleResync,
		handleRevoke,
	} = flow;
	return (
		<>
			{shareDialogTarget && (
				<ShareDialog
					folderName={projected.value.nodes.get(shareDialogTarget)?.displayName}
					busy={shareBusy}
					progress={shareProgress}
					error={shareError}
					selected={shareSelectedPubkeys}
					existing={new Set((shareGrantees.value.get(shareDialogTarget) ?? []).map((g) => g.pubkey))}
					onToggle={toggleShareRecipient}
					onSubmit={submitShare}
					onCancel={() => setShareDialogTarget(null)}
				/>
			)}
			{accessPanelTarget && (
				<AccessSheet
					folderName={projected.value.nodes.get(accessPanelTarget)?.displayName}
					grantees={shareGrantees.value.get(accessPanelTarget) ?? []}
					profiles={profiles.value}
					busy={accessBusy}
					onRevoke={(pubkey, name) => handleRevoke(accessPanelTarget, pubkey, name)}
					onAddPeople={() => addPeopleToShare(accessPanelTarget)}
					onResync={() => handleResync(accessPanelTarget)}
					onCloseAll={() => handleCloseAll(accessPanelTarget)}
					resyncBusy={resyncBusy}
					resyncDone={resyncDone}
					progress={shareProgress}
					error={shareError}
					onClose={() => {
						setAccessPanelTarget(null);
						setResyncDone(false);
						setShareError("");
					}}
				/>
			)}
		</>
	);
}
