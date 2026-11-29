// Ответ на звонок без пароля приложения. Сырой ключ на диск не пишется:
// оболочка кладёт его в Android Keystore под биометрию и отдаёт обратно
// только после пальца. Пароль остаётся обычным входом.

const DECLINED_PREFIX = "ugolok:callUnlockDeclined:";

// Дольше гудка звонящего (RING_TIMEOUT = 60 с): соединение после холодного
// старта не должно съесть окно, пока offer ещё жив.
export const AUTO_ANSWER_WINDOW_MS = 70000;

let autoAnswerUntil = 0;

export function shouldPromptEnrollment({ available, enrolled, declined }) {
	return available === true && enrolled !== true && declined !== true;
}

export function isCallUnlockDeclined(accountId, storage = defaultStorage()) {
	if (!storage || !accountId) return false;
	return storage.getItem(DECLINED_PREFIX + accountId) === "1";
}

export function setCallUnlockDeclined(accountId, declined, storage = defaultStorage()) {
	if (!storage || !accountId) return;
	const key = DECLINED_PREFIX + accountId;
	if (declined) storage.setItem(key, "1");
	else storage.removeItem(key);
}

// Автоответ только после явного «Принять». Открытие экрана и полноэкранный
// вызов сами по себе accepted не ставят. declined гасит ещё не исполненное да.
export function shouldArmAutoAnswer({ accepted, declined } = {}) {
	return accepted === true && declined !== true;
}

export function armAutoAnswer(now = Date.now(), windowMs = AUTO_ANSWER_WINDOW_MS) {
	autoAnswerUntil = now + windowMs;
}

export function consumeAutoAnswer(now = Date.now()) {
	if (now < autoAnswerUntil) {
		autoAnswerUntil = 0;
		return true;
	}
	return false;
}

export function clearAutoAnswer() {
	autoAnswerUntil = 0;
}

export function autoAnswerDeadline() {
	return autoAnswerUntil;
}

export async function warmCallMicrophone() {
	const getUserMedia = globalThis.navigator?.mediaDevices?.getUserMedia;
	if (!getUserMedia) return;
	try {
		const stream = await getUserMedia.call(globalThis.navigator.mediaDevices, { audio: true });
		for (const track of stream.getTracks()) track.stop();
	} catch {
		/* разрешение спросят снова в момент ответа */
	}
}

export function isBiometricCancel(err) {
	return String(err?.message || err || "").toLowerCase().includes("cancel");
}

export function bytesToB64(bytes) {
	const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let binary = "";
	for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
	return btoa(binary);
}

export function b64ToBytes(b64) {
	const binary = atob(b64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

export async function offerCallUnlockEnrollment(accountId, privKeyBytes, { vault, prompt, storage }) {
	const status = await vault.status(accountId);
	if (!shouldPromptEnrollment({
		available: status?.available,
		enrolled: status?.enrolled,
		declined: isCallUnlockDeclined(accountId, storage),
	})) return false;
	try {
		await vault.enroll({
			accountId,
			privKeyB64: bytesToB64(privKeyBytes),
			title: prompt.title,
			subtitle: prompt.subtitle,
			cancel: prompt.cancel,
		});
		setCallUnlockDeclined(accountId, false, storage);
		return true;
	} catch (err) {
		if (isBiometricCancel(err)) {
			setCallUnlockDeclined(accountId, true, storage);
			return false;
		}
		throw err;
	}
}

function defaultStorage() {
	try {
		if (typeof localStorage !== "undefined") return localStorage;
	} catch {
		/* нет хранилища */
	}
	return null;
}
