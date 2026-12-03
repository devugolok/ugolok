// Холодный ответ: «Принять» уже прошло на нативном экране, ключ лежит в
// одноразовом буфере. Второй палец здесь не спрашиваем. Без accepted в сеанс
// не входим — тап по телу уведомления звонок не берёт.
import { useEffect } from "preact/hooks";
import { listAccounts } from "../../../core/crypto/keystore.js";
import { t } from "../../signals/i18n.js";
import { currentUser } from "../../signals/auth.js";
import { armIncomingAutoAnswer } from "../../signals/call.js";
import { getPlatform } from "../../../platform/index.js";
import { b64ToBytes, shouldArmAutoAnswer } from "../../../domain/auth/call-unlock.js";

export function useCallUnlock(enterApp) {
	useEffect(() => {
		let cancelled = false;
		let running = false;
		let queued = false;
		async function consumeCallUnlock() {
			if (running) {
				queued = true;
				return;
			}
			running = true;
			try {
				do {
					queued = false;
					if (cancelled) return;
					const pending = await getPlatform().push.takePendingCall();
					if (cancelled || !pending?.accountId) continue;
					if (!shouldArmAutoAnswer({ accepted: pending.accepted === true, declined: false })) continue;
					if (currentUser.value) {
						armIncomingAutoAnswer();
						continue;
					}
					const vault = getPlatform().callVault;
					await vault.setOverLockScreen(true);
					const unlocked = await vault.unlock({
						accountId: pending.accountId,
						title: t("settings.pushBackground.callUnlockUnlockTitle"),
						subtitle: t("settings.pushBackground.callUnlockUnlockSubtitle"),
						cancel: t("common.cancel"),
					});
					if (cancelled || !unlocked?.privKeyB64) continue;
					const key = b64ToBytes(unlocked.privKeyB64);
					const list = await listAccounts();
					const account = list.find((a) => a.id === pending.accountId);
					await enterApp(pending.accountId, account?.login ?? "", key, { fromCall: true });
				} while (queued && !cancelled);
			} catch {
				// буфер пуст или сейф сломан — остаётся пароль, второй палец не показываем
				setTimeout(() => {
					if (!currentUser.value) getPlatform().callVault.setOverLockScreen(false).catch(() => {});
				}, 120000);
			} finally {
				running = false;
			}
		}
		consumeCallUnlock();
		const off = getPlatform().push.onOpen?.(() => {
			consumeCallUnlock();
		});
		const offAccept = getPlatform().push.onCallAccept?.(() => {
			if (!currentUser.value) {
				const note = getPlatform().push.noteSession;
				if (typeof note === "function") note({ unlocked: false });
				return;
			}
			armIncomingAutoAnswer();
		});
		return () => {
			cancelled = true;
			off?.();
			offAccept?.();
		};
	}, []);
}
