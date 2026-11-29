import { signal } from "@preact/signals";
import { parseInviteLocation, parseInviteText } from "../../domain/rooms/room-invite.js";
import { currentUser } from "./auth.js";

// ROOMS-SPEC.md §1.4 — "Быстрая связь" (Rooms) — состояние верхнеуровневой
// ветки (app.jsx's App()), НЕ внутри MainShell (иначе гостевые if внутри общей
// оболочки дают тот же класс расползающихся правок, что owner-scoping давался
// четырьмя заходами, см. ROOMS-SPEC). Вынесено в отдельный модуль (не app.jsx),
// потому что вход в "Быстрая связь" теперь строка списка внутри NavGroups
// (nav-groups.jsx) — тому нужен доступ к тем же сигналам, а app.jsx уже
// импортирует NavGroups (циклический импорт app.jsx↔nav-groups.jsx иначе).
export const roomsScreenActive = signal(false);
// Редизайн интерфейса, "область контента" (пользователь) — "Быстрая связь"
// модальным окном ПОВЕРХ MainShell вместо полноэкранной замены, со
// сворачиванием в активную сводку сайдбара (тот же принцип, что media-mini-bar
// у видео/музыки) — но ТОЛЬКО когда есть куда сворачивать (залогинен, есть
// MainShell/сайдбар); гостевой вход unlock.jsx's temp-chat — свой независимый
// Quick, этого сигнала не касается.
export const roomsMinimized = signal(false);

// К1/К2 (2026-10-10) — приглашение, пришедшее ссылкой https://…/r#<данные>
// (или старым видом https://…/#/r/<данные>). Человек, нажавший ссылку в СМС,
// должен сразу попасть в "Быструю связь" — мимо главной и вкладок, в любом
// состоянии (не вошёл / вошёл в аккаунт). Quick забирает приглашение отсюда
// и показывает экран "Вас позвали".
export const pendingInvite = signal(null); // {name, password, suffix} | null
// Сколько приглашений пришло за жизнь вкладки. Главная (unlock.jsx) сравнивает его со своим
// последним переходом и вычисляет вид без эффекта; Quick обнуляет pendingInvite, счётчик — нет.
export const inviteArrivals = signal(0);

// Не вошедшему roomsScreenActive НЕ ставим: его приглашение показывает сама
// главная (unlock.jsx, вид temp-chat — с шапкой и вёрсткой главной), а
// оставшийся true после ухода гостя открыл бы оверлей комнаты сразу при
// последующем входе в аккаунт.
function openInvite(invite) {
	pendingInvite.value = invite;
	inviteArrivals.value += 1;
	if (currentUser.value) {
		roomsScreenActive.value = true;
		roomsMinimized.value = false;
	}
}

// Адресная строка сразу очищается: во фрагменте пароль комнаты, ему незачем
// оставаться в истории браузера и на скриншотах. Путь /r — обратно на
// главную, иначе перезагрузка вкладки снова открыла бы "Вас позвали".
export function captureInviteFromLocation() {
	const invite = parseInviteLocation({ pathname: location.pathname, hash: location.hash });
	if (!invite) return;
	history.replaceState(null, "", location.pathname.replace(/\/r\/?$/, "/") + location.search);
	openInvite(invite);
}

// Android App Links: система отдаёт приложению нажатую ссылку целиком
// (platform/capacitor.js, appUrlOpen / getLaunchUrl). true — это было
// приглашение.
export function acceptInviteUrl(url) {
	const invite = parseInviteText(url);
	if (!invite) return false;
	openInvite(invite);
	return true;
}
