// push-forward.mjs — пересылка событий мосту push-уведомлений (П0.3 решение
// (Б): путь ЗАПИСИ, не REQ-подписка — см. PROCESS-DOCS/NATIVE/PUSH-E0-REPORT.md).
//
// Разделение как у write-policy.mjs/whitelist-plugin.mjs: здесь — чистые
// функции (что пересылать, в каком виде), тестируются без сети и без strfry;
// сам fetch — единственная сторона с эффектом, инъекция для теста.
//
// Что уходит мосту: ТОЛЬКО kind, tags и created_at. Ни id, ни pubkey (для gift wrap это
// одноразовый ключ отправителя — бесполезен и не нужен для сопоставления),
// ни content, ни sig — мост сопоставляет получателя по тегу p/h (agent/internal/
// pushbridge/matcher.go), содержимое ему не нужно и не должно быть доступно
// (ИП3, А3).

// Категории из матрицы П0.1: личные/заявки (gift wrap), MLS-группы, звонки.
// Каналы (30060 и т.п.) сюда сознательно не входят — В2 по умолчанию.
export const PUSH_RELEVANT_KINDS = new Set([1059, 445, 20075]);

export function shouldForward(event) {
	return PUSH_RELEVANT_KINDS.has(event?.kind);
}

// created_at — публичное поле события; нужно мосту только для проверки тега
// «своего» (["un", …], канал «вебхук», src/domain/push/self-tag.js): тег
// привязан к created_at, без него подавление своих выключается.
export function buildForwardPayload(event) {
	const payload = { kind: event.kind, tags: event.tags ?? [] };
	if (Number.isInteger(event.created_at)) payload.created_at = event.created_at;
	return payload;
}

// Чужой kind 445 с известным h будит всю группу. Текст в пуш не кладётся.
// Частый повтор на одну цель (h или p) просто не пересылается: сообщение
// на реле остаётся, пуш — нет. 30 в минуту хватает живому чату.
const PUSH_PER_MINUTE = 30;
const pushWindows = new Map();

// NAY-42: одно и то же событие реле может прийти в плагин повторно и двумя
// доставками сразу. id известен здесь и не уходит в тело (ИП3). Склеивать
// kind+tags+created_at нельзя: два разных письма одной группы в одну секунду
// выглядят одинаково. Без id (старые тесты и кривой вход) не схлопываем.
// Успешный ответ моста помним 10 минут. Отказ или обрыв не помним: повтор
// реле сможет сходить ещё раз. Память процесса, не диск.
export const PUSH_EVENT_DEDUP_MS = 10 * 60 * 1000;
const DEDUP_MAX = 4096;
const seenUntil = new Map();
const inflight = new Set();

export function resetPushWindows() {
	pushWindows.clear();
	seenUntil.clear();
	inflight.clear();
}

function eventId(event) {
	const id = event?.id;
	return typeof id === "string" && id.length > 0 ? id : "";
}

function pruneSeen(now) {
	for (const [id, until] of seenUntil) {
		if (until <= now) seenUntil.delete(id);
	}
}

// true — этот вызов забирает отправку. Для id с претензией держим inflight,
// пока fetch не закончился: второй вызов в том же тике не создаёт второй POST.
function claimForward(event, now) {
	const id = eventId(event);
	if (!id) return true;
	pruneSeen(now);
	const until = seenUntil.get(id);
	if (inflight.has(id) || (until !== undefined && until > now)) return false;
	inflight.add(id);
	return true;
}

function finishForward(event, ok, now) {
	const id = eventId(event);
	if (!id) return;
	inflight.delete(id);
	if (!ok) return;
	pruneSeen(now);
	while (seenUntil.size >= DEDUP_MAX) {
		const oldest = seenUntil.keys().next().value;
		seenUntil.delete(oldest);
	}
	seenUntil.set(id, now + PUSH_EVENT_DEDUP_MS);
}

function pushTarget(event) {
	const tags = event?.tags ?? [];
	const wanted = event?.kind === 445 ? "h" : "p";
	const tag = tags.find((t) => t?.[0] === wanted && t[1]);
	return `${event?.kind}:${tag?.[1] ?? ""}`;
}

export function pushWithinLimit(event, now = Date.now()) {
	const key = pushTarget(event);
	let entry = pushWindows.get(key);
	if (!entry || now - entry.start >= 60_000) {
		entry = { start: now, count: 0 };
		pushWindows.set(key, entry);
	}
	entry.count += 1;
	return entry.count <= PUSH_PER_MINUTE;
}

// forward — строго не блокирует вызывающего (П0.3: «плагин должен пересылать
// событие мосту строго асинхронно, не блокируя и не завися от решения
// принять/отклонить само событие»). Не возвращает промис вызывающему намеренно —
// вызывающий код (whitelist-plugin.mjs) не должен даже иметь возможность
// случайно на него await'нуть. Ошибки/таймаут моста проглатываются здесь же
// (ИП7: отказ моста не должен быть виден остальной части relay).
export function forward(event, { url, token, fetchImpl = fetch, timeoutMs = 3000, now = Date.now() } = {}) {
	if (!url || !token) return; // push не настроен на этом острове (ИП6) — тихо ничего не делаем
	if (!shouldForward(event)) return;
	if (!claimForward(event, now)) return;
	if (!pushWithinLimit(event, now)) {
		finishForward(event, false, now);
		return;
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	let pending;
	try {
		pending = fetchImpl(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(buildForwardPayload(event)),
			signal: controller.signal,
		});
	} catch {
		// ИП7: синхронный бросок fetch не должен выйти в плагин. id не помним.
		finishForward(event, false, now);
		clearTimeout(timer);
		return;
	}

	Promise.resolve(pending)
		.then((res) => {
			finishForward(event, Boolean(res?.ok), now);
		})
		.catch(() => {
			// Намеренно молча: см. заголовок файла, ИП7. Отдельной метрики отказов
			// моста здесь нет — это внутренняя эксплуатационная деталь моста
			// (у него свои логи), не relay. id не запоминаем: повтор реле сможет
			// сходить ещё раз.
			finishForward(event, false, now);
		})
		.finally(() => clearTimeout(timer));
}
