// NAY-52 — подсказки об устройстве через возможности, а не разбор UA.
// Статья: https://evilmartians.com/chronicles/how-to-detect-safari-and-ios-versions-with-ease
// UA оставляем только там, где без него нельзя (версия Chromium WebView, подпись
// в диагностике, порядок карточек «Скачать» по ОС — см. visitor-platform.js).

/** Похоже на телефон/планшет: грубый указатель или нет hover. */
export function isCoarsePointerDevice({ matchMedia } = {}) {
	const mm = matchMedia ?? globalThis.matchMedia;
	if (typeof mm !== "function") return false;
	try {
		if (mm("(pointer: coarse)").matches) return true;
		if (mm("(hover: none)").matches && mm("(pointer: fine)").matches === false) return true;
		return false;
	} catch {
		return false;
	}
}

/**
 * ОС для подписей/диагностики.
 * Сначала userAgentData.platform (Chromium), затем UA — иначе никак не отличить
 * Windows/macOS/Linux для карточек загрузки и строки в «Диагностике».
 * iPadOS 13+ masquerade (Mac UA + touch) — как в visitor-platform.
 */
export function detectOsFromHints({
	userAgent = "",
	platform = "",
	userAgentDataPlatform = "",
	maxTouchPoints = 0,
} = {}) {
	const ua = String(userAgent);
	const pf = String(userAgentDataPlatform || platform).toLowerCase();

	if (/android/i.test(ua) || pf.includes("android")) return "android";
	if (/iphone|ipod/i.test(ua)) return "ios";
	if (/ipad/i.test(ua)) return "ios";
	// iPadOS desktop UA
	if ((/macintosh|mac os x/i.test(ua) || pf.startsWith("mac")) && maxTouchPoints > 1) return "ios";
	if (/windows/i.test(ua) || pf.startsWith("win")) return "windows";
	if (/macintosh|mac os x/i.test(ua) || pf.startsWith("mac")) return "macos";
	if (/cros/i.test(ua) || pf.includes("cros") || pf.includes("chrome os")) return "web";
	if (/linux/i.test(ua) || pf.startsWith("linux")) return "linux";
	return "web";
}

export function readNavigatorOsHints(nav = globalThis.navigator) {
	if (!nav) {
		return { userAgent: "", platform: "", userAgentDataPlatform: "", maxTouchPoints: 0 };
	}
	return {
		userAgent: nav.userAgent ?? "",
		platform: nav.platform ?? "",
		userAgentDataPlatform: nav.userAgentData?.platform ?? "",
		maxTouchPoints: nav.maxTouchPoints || 0,
	};
}
