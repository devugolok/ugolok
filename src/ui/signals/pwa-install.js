import { signal } from "@preact/signals";

// Экран «Скачать» — системное предложение «Установить приложение» (Chrome,
// Edge, Android). Браузер присылает beforeinstallprompt один раз и рано, ещё
// до того, как человек откроет «Скачать», — ловим его при запуске и держим
// здесь; кнопка на экране вызывает prompt() уже по нажатию. Safari и Firefox
// такого события не шлют — там остаются текстовые шаги.
export const installPrompt = signal(null);

export function startInstallPromptCapture() {
	window.addEventListener("beforeinstallprompt", (e) => {
		e.preventDefault();
		installPrompt.value = e;
	});
	window.addEventListener("appinstalled", () => {
		installPrompt.value = null;
	});
}
