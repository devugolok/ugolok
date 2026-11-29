// Отложенное сохранение (черновик и т.п.): schedule(run) откладывает run на delayMs, новый
// schedule заменяет прежний; cancel() — забыть отложенное (например, сообщение уже отправлено);
// flush() — выполнить отложенное сейчас. При размонтировании отложенное ВЫПОЛНЯЕТСЯ, а не
// теряется: раньше черновик чата, набранный менее чем за секунду до «Назад» или перехода в
// другой чат, пропадал (таймер просто снимался).
import { useRef, useEffect } from "preact/hooks";

export function createDebouncedSaver(delayMs) {
	let pending = null; // { timer, run }
	const cancel = () => {
		if (!pending) return;
		clearTimeout(pending.timer);
		pending = null;
	};
	const flush = () => {
		if (!pending) return;
		const { run } = pending;
		cancel();
		run();
	};
	const schedule = (run) => {
		cancel();
		const entry = { run, timer: null };
		entry.timer = setTimeout(() => {
			if (pending === entry) pending = null;
			run();
		}, delayMs);
		pending = entry;
	};
	return { schedule, cancel, flush, isPending: () => pending !== null };
}

export function useDebouncedSave(delayMs) {
	const ref = useRef(null);
	if (!ref.current) ref.current = createDebouncedSaver(delayMs);
	useEffect(() => () => ref.current.flush(), []);
	return ref.current;
}
