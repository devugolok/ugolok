// DESIGN.md, этап 33, формализация 3 — не автомат, монотонный guard. "Живёт как
// актор" (ТЗ пользователя, star-topology-мир с явными акторами) — здесь просто
// объект с closure-состоянием, созданный/выброшенный вместе с жизненным циклом
// компонента канала (useState(() => createRateLimiter()) в ChannelDetail).
//
// Скользящее окно: не больше N успешных действий каждого вида за windowMs.
// Комментарии и реакции — 3 за 5 с (решение владельца, 2026-10-29): одно в 5 с
// отклоняло второй комментарий, написанный следом, и снятие только что
// поставленного сердечка. Посты и общий чат канала — по-прежнему 1 за 5 с.
// Relay (server/strfry/rate-limit.mjs) отдельно держит 300 событий в минуту на ключ —
// 3 за 5 с (36 в минуту) далеко ниже, сервер менять не нужно.
export const DEFAULT_MAX_PER_WINDOW = Object.freeze({ comment: 3, react: 3 });

export function createRateLimiter(windowMs = 5000, maxPerWindow = DEFAULT_MAX_PER_WINDOW) {
	const history = new Map(); // actionType -> времена успешных действий в текущем окне
	const limitFor = (actionType) => (typeof maxPerWindow === "number" ? maxPerWindow : (maxPerWindow?.[actionType] ?? 1));
	return {
		tryAction(actionType, now = Date.now()) {
			const recent = (history.get(actionType) ?? []).filter((at) => now - at < windowMs);
			if (recent.length >= limitFor(actionType)) {
				history.set(actionType, recent);
				return false; // отклонённая попытка окно не сдвигает
			}
			recent.push(now);
			history.set(actionType, recent);
			return true;
		},
	};
}
