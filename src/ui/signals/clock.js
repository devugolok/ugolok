// Общие «часы» экранов: одно значение now (мс) и один таймер на всё приложение, пока часы кому-то
// нужны. Раньше окно чата держало три своих тика (30 с, 60 с и срок «повторить»), и каждый
// перерисовывал окно отдельно. Компонент берёт время через useClock(): первый подписчик запускает
// таймер и сразу обновляет now, последний — останавливает. Точный срок (кнопка «повторить» ровно
// через минуту) — wakeClockAt(ms): одно пробуждение, которое тоже просто обновляет now.
import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";

export const CLOCK_TICK_MS = 30_000;
export const now = signal(Date.now());

let users = 0;
let timer = null;

export function touchClock() {
	now.value = Date.now();
}

// Подписка на часы без компонента (тесты, сервисы): возвращает отписку.
export function startClock() {
	users += 1;
	if (users === 1) {
		touchClock();
		timer = setInterval(touchClock, CLOCK_TICK_MS);
		if (typeof timer?.unref === "function") timer.unref();
	}
	let stopped = false;
	return () => {
		if (stopped) return;
		stopped = true;
		users -= 1;
		if (users === 0) {
			clearInterval(timer);
			timer = null;
		}
	};
}

// Разбудить часы к сроку atMs (если он в будущем). Возвращает отмену.
export function wakeClockAt(atMs) {
	const delay = atMs - Date.now();
	if (!(delay > 0)) return () => {};
	const id = setTimeout(touchClock, delay);
	return () => clearTimeout(id);
}

export function clockUsers() {
	return users;
}

// Текущее время в компоненте: подписывает компонент на общий тик.
export function useClock() {
	useEffect(() => startClock(), []);
	return now.value;
}
