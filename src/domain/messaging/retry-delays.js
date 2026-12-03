// Повтор асинхронного действия с растущими паузами: «нет живого ключа устройства» собеседника
// проходит сам, когда он откроет Уголок и опубликует свежий ключ; одно 3012 без повтора теряется.
// run() — попытка (бросает при неудаче), shouldRetry(error) — стоит ли ждать, schedule — setTimeout
// (подменяется в тестах). Возвращает функцию отмены.
export function retryWithDelays(run, shouldRetry, delaysMs, schedule = setTimeout, clear = clearTimeout) {
	let cancelled = false;
	let timer = null;
	function next(index) {
		if (cancelled || index >= delaysMs.length) return;
		timer = schedule(async () => {
			if (cancelled) return;
			try {
				await run();
			} catch (e) {
				if (shouldRetry(e)) next(index + 1);
			}
		}, delaysMs[index]);
	}
	next(0);
	return () => {
		cancelled = true;
		if (timer != null) clear(timer);
	};
}
