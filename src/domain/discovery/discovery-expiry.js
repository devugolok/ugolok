// Срок видимости карточки «Кто здесь» (kind 30073). БЕЗ зависимостей от
// браузерного API: файл импортируют и клиент (parseDiscoveryEvent), и серверный
// write-policy плагин strfry (server/strfry/write-policy.mjs), как wordfilter.js.
//
// Видимая карточка обязана нести NIP-40 expiration, совпадающий с visibleUntil
// в content, и не дальше суток (максимум DISCOVERY_DURATIONS) от created_at.
// Раньше потолка не было нигде: бот, переиздающий карточку раз в 18 часов,
// висел в разделе бесконечно, а клиент с произвольным visibleUntil мог
// поставить видимость на годы.
export const DISCOVERY_MAX_TTL_SEC = 86400;
export const DISCOVERY_CLOCK_SLACK_SEC = 60;

// null — всё в порядке (или карточка скрыта / content не JSON: этим занимаются
// другие проверки); иначе — короткая причина для журнала и ответа реле.
export function discoveryExpiryProblem(event) {
	let content;
	try {
		content = JSON.parse(event?.content ?? "");
	} catch {
		return null;
	}
	if (!content || typeof content !== "object" || !content.visible) return null;
	const tag = (Array.isArray(event?.tags) ? event.tags : []).find((t) => Array.isArray(t) && t[0] === "expiration");
	const expiration = tag ? Number(tag[1]) : NaN;
	if (!Number.isFinite(expiration) || expiration <= 0) return "missing-expiration";
	if (Number(content.visibleUntil) !== expiration) return "expiration-mismatch";
	const createdAt = Number(event?.created_at);
	if (!Number.isFinite(createdAt) || expiration > createdAt + DISCOVERY_MAX_TTL_SEC + DISCOVERY_CLOCK_SLACK_SEC) return "expiration-too-far";
	return null;
}
