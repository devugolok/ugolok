// Экран «Скачать» (2026-10-10) — с какой системы пришёл посетитель, чтобы
// первым предложить подходящую сборку. Только подсказка для порядка карточек:
// все варианты на экране всё равно видны, ошибка тут ничего не ломает.
//
// Чистая функция от полей navigator — тестируется без браузера.
// NAY-52: для выбора APK/dmg/exe нужна именно ОС, а не «умеет ли WebRTC».
// Поэтому UA/platform остаются; userAgentData.platform берём первым, когда есть.
// Возможности (beforeinstallprompt, matchMedia, share) — в своих местах без UA.

// "android" | "ios" | "windows" | "macos" | "linux" | "other"
export function detectVisitorPlatform({ userAgent = "", platform = "", maxTouchPoints = 0 } = {}) {
	const ua = userAgent.toLowerCase();
	const pf = platform.toLowerCase();
	// Android раньше Linux: в UA Android-браузеров есть и "Linux".
	if (ua.includes("android") || pf.includes("android")) return "android";
	if (/iphone|ipad|ipod/.test(ua)) return "ios";
	// iPadOS 13+ в Safari притворяется Mac'ом — выдаёт его только сенсорный экран.
	if ((ua.includes("macintosh") || pf.startsWith("mac")) && maxTouchPoints > 1) return "ios";
	if (ua.includes("windows") || pf.startsWith("win")) return "windows";
	if (ua.includes("macintosh") || ua.includes("mac os x") || pf.startsWith("mac")) return "macos";
	if (ua.includes("cros") || pf.includes("cros") || pf.includes("chrome os")) return "other";
	if (ua.includes("linux") || pf.startsWith("linux")) return "linux";
	return "other";
}

export function currentVisitorPlatform() {
	if (typeof navigator === "undefined") return "other";
	return detectVisitorPlatform({
		userAgent: navigator.userAgent,
		// Chromium: userAgentData.platform надёжнее замороженного UA (macOS 10_15_7 и т.п.).
		platform: navigator.userAgentData?.platform || navigator.platform || "",
		maxTouchPoints: navigator.maxTouchPoints || 0,
	});
}
