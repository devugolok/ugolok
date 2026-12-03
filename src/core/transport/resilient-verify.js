// Проверка подписей батча с гарантированным сроком. Основной путь — воркер
// (crypto.worker.js через Comlink); у Comlink-вызова нет таймаута, и зависший или
// умерший воркер навсегда останавливал цепочку flush подписки (subscriber.js):
// новые сообщения переставали доходить до открытого чата. Теперь: воркер не ответил
// за timeoutMs или упал — тот же батч проверяется в главном потоке (тот же verify из
// core/crypto/sign.js), и следующие cooldownMs воркер не используется вовсе.
export const VERIFY_TIMEOUT_MS = 10_000;
export const WORKER_COOLDOWN_MS = 60_000;

const TIMEOUT = Symbol("verify-timeout");

export function createResilientVerify(workerVerify, mainVerify, { timeoutMs = VERIFY_TIMEOUT_MS, cooldownMs = WORKER_COOLDOWN_MS, now = () => Date.now(), onFallback } = {}) {
	let workerDisabledUntil = 0;

	function verifyOnMain(events) {
		return events.map((event) => {
			try {
				return !!mainVerify(event);
			} catch {
				return false;
			}
		});
	}

	return async function verifyBatch(events) {
		if (!workerVerify || now() < workerDisabledUntil) return verifyOnMain(events);
		let timer;
		const timeout = new Promise((resolve) => {
			timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
		});
		let result;
		try {
			result = await Promise.race([Promise.resolve().then(() => workerVerify(events)), timeout]);
		} catch (err) {
			result = err instanceof Error ? err : new Error(String(err));
		} finally {
			clearTimeout(timer);
		}
		if (Array.isArray(result) && result.length === events.length) return result;
		workerDisabledUntil = now() + cooldownMs;
		onFallback?.(result === TIMEOUT ? "timeout" : "error", events.length);
		return verifyOnMain(events);
	};
}
