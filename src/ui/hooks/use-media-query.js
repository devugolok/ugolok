import { useEffect, useState } from "preact/hooks";

function matches(query) {
	return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query).matches : false;
}

// Совпадает ли медиазапрос сейчас; перерисовка при смене (поворот, ширина окна).
// Без matchMedia (старый движок, тест без окна) — false: раскладка телефона.
export function useMediaQuery(query) {
	const [value, setValue] = useState(() => matches(query));
	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
		const mql = window.matchMedia(query);
		const onChange = () => setValue(mql.matches);
		onChange();
		mql.addEventListener?.("change", onChange);
		return () => mql.removeEventListener?.("change", onChange);
	}, [query]);
	return value;
}

export function prefersReducedMotion() {
	return matches("(prefers-reduced-motion: reduce)");
}
