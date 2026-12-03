// Автопрокрутка ленты сообщений комнаты: к новому сообщению — только если человек был
// у низа (или это первая загрузка истории). Вынесено из screens/quick/index.jsx (2026-10-22).
import { useEffect, useRef } from "preact/hooks";

export function useRoomAutoscroll(messages, screen) {
	// Автопрокрутка к последнему сообщению (найдено пользователем — без неё
	// список растягивал всю страницу и новые сообщения было не видно без
	// ручной прокрутки). lastMessageIdRef — найдено пользователем живой
	// проверкой: room.tick() (~раз в секунду) даёт getMessages() новую
	// ссылку на массив даже без новых сообщений, а эффект был завязан на
	// саму ссылку — прокрутка дёргалась постоянно, мешая читать историю
	// выше. Теперь скроллим только когда id последнего сообщения реально
	// сменился.
	const messagesScrollRef = useRef(null);
	const lastMessageIdRef = useRef(null);
	// "У низа был" — держим ОТДЕЛЬНО, через scroll-события, а не пересчётом
	// в момент нового сообщения: найдено пользователем живой проверкой —
	// пересчёт ПОСЛЕ того, как бабл уже добавлен в DOM, меряет scrollHeight,
	// УЖЕ выросший на высоту этого бабла, против старого scrollTop — любое
	// сообщение выше ~96px (перенос на несколько строк — обычное дело)
	// ошибочно читалось как "ушёл наверх читать историю", и прокрутка не
	// срабатывала вовсе.
	const wasNearBottomRef = useRef(true);

	useEffect(() => {
		const el = messagesScrollRef.current;
		if (!el) return;
		function updateWasNearBottom() {
			wasNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
		}
		el.addEventListener("scroll", updateWasNearBottom, { passive: true });
		return () => el.removeEventListener("scroll", updateWasNearBottom);
		// [screen], не [] — найдено внешним ревью: экран входа и рабочий экран
		// комнаты один и тот же компонент (условный рендер по screen, не
		// перемонтирование), при монтировании .quick-messages ещё нет в DOM
		// (виден экран входа) — с [] слушатель не навешивался НИКОГДА, вход в
		// комнату на это не реагировал.
	}, [screen]);

	useEffect(() => {
		const last = messages[messages.length - 1];
		if (!last || last.id === lastMessageIdRef.current) return;
		const isFirstLoad = lastMessageIdRef.current === null;
		lastMessageIdRef.current = last.id;
		const el = messagesScrollRef.current;
		if (!el) return;
		// .scrollTop контейнера напрямую, а не scrollIntoView — тот, найдено
		// пользователем живой проверкой, попутно чуть прокручивал и саму
		// страницу (пытается довести элемент в видимость во ВСЕХ предках со
		// скроллом, не только в ближайшем). Прокручиваем только если
		// пользователь и так был у низа (или это первая загрузка истории) —
		// иначе не мешаем читать более старые сообщения.
		if (isFirstLoad || wasNearBottomRef.current) {
			el.scrollTop = el.scrollHeight;
			wasNearBottomRef.current = true;
		}
	}, [messages]);

	// Новая комната — сброс: иначе isFirstLoad (сравнение с lastMessageIdRef) уйдёт в false
	// с первого же сообщения, а wasNearBottomRef унесёт состояние прежней комнаты.
	function resetAutoscroll() {
		wasNearBottomRef.current = true;
		lastMessageIdRef.current = null;
	}

	return { messagesScrollRef, resetAutoscroll };
}
