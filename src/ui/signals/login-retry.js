// Повтор незавершённого входа: после провала connect() (relay молчал 8 с, обрыв посреди шагов)
// вход повторяется сам с растущей паузой, а при сигнале «связь вернулась» (пул снова connected,
// online, возврат из фона) — сразу. Один таймер, без параллельных попыток: run() сам
// присоединяется к идущему входу (connect-session), здесь только «когда».
export const LOGIN_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];

export function createLoginRetry({ run, delays = LOGIN_RETRY_DELAYS_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
	let timer = null;
	let attempt = 0;
	let running = false;

	function clear() {
		if (timer !== null) {
			clearTimer(timer);
			timer = null;
		}
	}

	async function fire() {
		timer = null;
		if (running) return;
		running = true;
		try {
			await run();
			attempt = 0;
		} catch {
			schedule();
		} finally {
			running = false;
		}
	}

	// После очередного провала: следующая попытка через delays[attempt] (последняя — потолок).
	function schedule() {
		clear();
		const delay = delays[Math.min(attempt, delays.length - 1)];
		attempt += 1;
		timer = setTimer(fire, delay);
		if (typeof timer?.unref === "function") timer.unref();
	}

	// «Связь вернулась»: не ждать паузу — попробовать сейчас (если попытка уже идёт — ничего).
	function now() {
		if (running) return;
		clear();
		fire();
	}

	function cancel() {
		clear();
		attempt = 0;
	}

	return { schedule, now, cancel, pending: () => timer !== null || running };
}
