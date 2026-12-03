import { getPreLoginTheme } from "../../theme/pre-login-theme.js";

// «Свет из угла» на стартовом экране — только CSS (screens/start.css, .auth-layout--light), без
// JS-цикла. Здесь — две вещи, которые CSS сам не знает: слабое ли устройство (lightClass: свет остаётся
// картинкой без движения) и скрыта ли вкладка (тогда анимация на паузе). Выключатель целиком:
// <html data-start-light="off"> или --start-light-display: none в :root.
//
// auth-layout--paper — светлая стартовая «бумажный уют» (NAY-81). Класс только при светлой теме
// до входа: тёмная остаётся на прежнем «диване». Комната быстрой связи этот класс не получает —
// её корень собирается отдельно, без lightClass().

// Слабое устройство или экономия трафика: ≤2 ГБ памяти, ≤2 ядра, включён Data Saver.
export function lightMode({ saveData = false, deviceMemory = 0, cores = 0 } = {}) {
	if (saveData) return "still";
	if (deviceMemory > 0 && deviceMemory <= 2) return "still";
	if (cores > 0 && cores <= 2) return "still";
	return "full";
}

// Классы корня стартового экрана. theme — «light» | «dark» до входа.
export function startLayoutClass({ still = false, theme = "light" } = {}) {
	const parts = ["auth-layout--light"];
	if (still) parts.push("auth-layout--still");
	if (theme === "light") parts.push("auth-layout--paper");
	return parts.join(" ");
}

// Свет всегда, «без движения» — на слабом устройстве, «бумага» — только в светлой теме.
export const lightClass = () => startLayoutClass({ still: readLightMode() === "still", theme: getPreLoginTheme() });

export function readLightMode(nav = typeof navigator !== "undefined" ? navigator : {}) {
	return lightMode({ saveData: Boolean(nav.connection?.saveData), deviceMemory: nav.deviceMemory ?? 0, cores: nav.hardwareConcurrency ?? 0 });
}

// Ставит на <html> data-light-paused в скрытой вкладке; возвращает функцию-снятие.
// Подписка одна — visibilitychange; таймеров нет.
export function attachStartLight(doc = document) {
	const root = doc.documentElement;
	const sync = () => {
		if (doc.hidden) root.setAttribute("data-light-paused", "");
		else root.removeAttribute("data-light-paused");
	};
	sync();
	doc.addEventListener("visibilitychange", sync);
	return () => {
		doc.removeEventListener("visibilitychange", sync);
		root.removeAttribute("data-light-paused");
	};
}
