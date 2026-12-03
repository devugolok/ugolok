import { signal } from "@preact/signals";

// NAY-107: две оболочки, пороги 64em / 80em как в minimal.css.
// Ниже 64em — всегда мобильная; от 80em — всегда десктоп;
// между ними портрет как телефон, альбом как десктоп.
export const DESKTOP_SHELL_MQ =
	"(min-width: 80em), (min-width: 64em) and (max-width: 79.99em) and (orientation: landscape)";

export const desktopShell = signal(readDesktopShell());

function readDesktopShell() {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return window.matchMedia(DESKTOP_SHELL_MQ).matches;
}

export function startShellLayoutWatch() {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
	const mq = window.matchMedia(DESKTOP_SHELL_MQ);
	const update = () => {
		desktopShell.value = mq.matches;
	};
	update();
	mq.addEventListener("change", update);
	return () => mq.removeEventListener("change", update);
}

export function isRootPlace(p) {
	return p?.kind === "chat" && !p.id;
}

export function isNestedConversation(p) {
	return (p?.kind === "chat" && !!p.id) || (p?.kind === "channel" && !!p.id);
}

export function isListPlace(p) {
	return !isNestedConversation(p);
}

// Нижние вкладки остаются на списках и внутри канала.
// В личном чате и на странице записи их нет: там композер или только safe-area.
export function hidesBottomNav(p) {
	if (p?.kind === "chat" && !!p.id) return true;
	if (p?.kind === "channel" && !!p.postId && p.subTab !== "chat") return true;
	return false;
}

export function keyboardInsetPx() {
	if (typeof document === "undefined") return 0;
	const raw = getComputedStyle(document.documentElement).getPropertyValue("--keyboard-inset");
	const n = Number.parseFloat(raw);
	return Number.isFinite(n) ? n : 0;
}

export function prefersReducedMotion() {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// Шапка прячется только на списках, не в открытом разговоре,
// не при клавиатуре и не при «меньше движения».
export function nextChromeHidden({ hidden, reducedMotion, keyboardOpen, listView, scrollTop, deltaY }) {
	if (reducedMotion || keyboardOpen || !listView) return false;
	if (scrollTop <= 8) return false;
	if (!hidden && deltaY > 10) return true;
	if (hidden && deltaY < -10) return false;
	return hidden;
}

export { readDesktopShell };
