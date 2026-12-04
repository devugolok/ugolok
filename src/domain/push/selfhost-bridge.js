// Адрес своего push-моста после сопряжения «Свой сервер».
// Берётся только из /status или пейринг-кода этой сборки. Из host:port
// агента адрес не собирается: официальный клиент иначе остаётся на
// pushBridge из config.json, даже когда сообщения живут на своём relay.
//
// Зеркало в localStorage — чтобы available() и регистрация видели адрес
// синхронно, без расшифровки настроек. Секрета в адресе нет.

export const OWN_PUSH_BRIDGE_KEY = "ugolok:push.ownBridge";

export function normalizeInstancePushUrl(value) {
	if (typeof value !== "string") return "";
	let url;
	try {
		url = new URL(value.trim());
	} catch {
		return "";
	}
	if (url.protocol !== "https:") return "";
	if (url.username || url.password || url.search || url.hash) return "";
	const path = url.pathname.replace(/\/+$/, "") || "/";
	if (path !== "/push") return "";
	if (!url.hostname) return "";
	return `https://${url.host}/push`;
}

// status — ответ агента /status, pairing — разобранный пейринг-код.
// Поле push у старого агента отсутствует: тогда пустая строка, клиент
// остаётся на официальном мосте, пока человек не вставит код новой сборки.
export function instancePushUrl(status, pairing) {
	return normalizeInstancePushUrl(status?.push) || normalizeInstancePushUrl(pairing?.push) || "";
}

export function readOwnPushBridge() {
	if (typeof localStorage === "undefined") return "";
	try {
		return normalizeInstancePushUrl(localStorage.getItem(OWN_PUSH_BRIDGE_KEY));
	} catch {
		return "";
	}
}

export function writeOwnPushBridge(url) {
	if (typeof localStorage === "undefined") return;
	try {
		const normalized = normalizeInstancePushUrl(url);
		if (normalized) localStorage.setItem(OWN_PUSH_BRIDGE_KEY, normalized);
		else localStorage.removeItem(OWN_PUSH_BRIDGE_KEY);
	} catch {
		// приватный режим — регистрация просто останется на официальном мосте
	}
}
