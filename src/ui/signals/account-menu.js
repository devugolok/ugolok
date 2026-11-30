import { signal } from "@preact/signals";

// Полоса «Ещё» на экране контактов живёт в шапке экрана, не в сворачиваемой
// оболочке. Открыть меню учётки она может только сигналом: состояние меню
// держит оболочка.
export const accountMenuRequest = signal(0);

export function requestAccountMenu() {
	accountMenuRequest.value += 1;
}
