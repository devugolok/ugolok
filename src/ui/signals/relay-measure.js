// Замер задержки реле для экрана «Диагностика» — без зависимостей от транспорта (тестируется node --test).
import { probeRelay as probeRelayEndpoint, RELAY_PROBE_TIMEOUT_MS } from "../../core/transport/endpoint-health.js";
import { transportUrlFor } from "../../core/transport/endpoint-candidates.js";
import { withDeadline } from "../../core/transport/deadline.js";

// Задержка — та же проба, что у общего владельца проверок сервисов (signals/service-health.js):
// одноразовое WebSocket-соединение до открытия (endpoint-health.js::probeRelay, таймаут 8 с).
// Живой прогон 0.0.27 (прод): строка реле показывала «нет ответа», кнопка висела на «Замеряю…»,
// а журнал и боковая панель — «Реле на связи, 2136 мс». Раньше здесь был свой замер (REQ kind:0
// по одноразовому соединению): на реле, которое без входа (NIP-42 AUTH) отвечает CLOSED, а не
// EOSE, он ждал до таймаута и показывал «нет ответа», а «ещё не замеряли» выглядело так же.
// Теперь: одна проба на оба места, жёсткий срок поверх неё (кнопка не может зависнуть), и
// «замеряю» / «нет ответа за N с» — разные строки.
export const RELAY_MEASURE_TIMEOUT_MS = RELAY_PROBE_TIMEOUT_MS;
const MEASURE_GRACE_MS = 1000;

// latencyMs: число — ответил; null — не ответил за timeoutMs (или ошибка соединения).
export async function measureRelay(url, { probe = probeRelayEndpoint, timeoutMs = RELAY_MEASURE_TIMEOUT_MS } = {}) {
	try {
		const r = await withDeadline(Promise.resolve().then(() => probe(transportUrlFor(url), { timeoutMs })), timeoutMs + MEASURE_GRACE_MS);
		return { url, latencyMs: r?.ok && Number.isFinite(r.ms) ? r.ms : null };
	} catch {
		return { url, latencyMs: null };
	}
}

