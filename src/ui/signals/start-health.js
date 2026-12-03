// Замер сервисов для строки состояния на стартовом экране. РЕШЕНИЕ ПОЛЬЗОВАТЕЛЯ 2026-10-22:
// никаких фоновых проб relay — замеряем при открытии экрана и по «Замерить снова», не раз в N секунд.
// Поэтому тут нет таймера и подписок: measureStartHealth() делает ОДИН проход и всё.
// TURN до входа проверить нельзя (учётки выдаются по подписи ключом сеанса) — честно «после входа».
import { signal } from "@preact/signals";
import { readBootstrapEndpoints } from "../../domain/settings/bootstrap-endpoints.js";
import { ensureRuntimeConfig } from "../../domain/settings/runtime-config.js";
import { probeRelayRoundTrip, probeBlossom, withRetry } from "../../core/transport/endpoint-health.js";
import { rowFromProbe, SLOW_MS } from "./start-health-core.js";

export { SLOW_MS, deriveStartStatus } from "./start-health-core.js";

// Первый GET Blossom на холодном старте платит за новое TLS (~1 с) и всегда
// выглядит «медленным» при пороге 500 мс. Повтор по уже открытому соединению —
// та задержка, про которую плашка. Если и повтор медленный, плашка остаётся.
async function warmIfSlow(first, again, { slowMs = SLOW_MS, extra = 2, isCancelled = () => false } = {}) {
	let best = first;
	if (!first?.ok || !Number.isFinite(first.ms) || first.ms <= slowMs) return first;
	for (let i = 0; i < extra; i++) {
		if (isCancelled()) return best;
		const next = await again();
		if (isCancelled()) return best;
		if (!next?.ok || !Number.isFinite(next.ms)) return best;
		if (next.ms < best.ms) best = next;
		if (best.ms <= slowMs) return best;
	}
	return best;
}

const PROBE_TIMEOUT_MS = 6000;

export const startHealth = signal({
	relay: { status: "idle", ms: null },
	blossom: { status: "idle", ms: null },
	turn: { status: "later", ms: null },
});

let run = 0;

// Один проход. Повторный вызов во время замера заменяет прежний (устаревший результат
// не записывается). Новая попытка на каждый сервис — одна, через 0.7 с, только если первая
// не удалась: одиночный сбой на плохой сети — не «нет соединения».
// Медленный, но успешный Blossom перепроверяется ещё до двух раз: первый запрос
// на холодном соединении включает рукопожатие и сам по себе не значит «медленно».
export async function measureStartHealth({ probes = {}, loadConfig = ensureRuntimeConfig } = {}) {
	const mine = ++run;
	startHealth.value = { ...startHealth.peek(), relay: { status: "checking", ms: null }, blossom: { status: "checking", ms: null } };
	try {
		await loadConfig();
	} catch {
		// config.json недоступен — берём то, что есть
	}
	if (mine !== run) return startHealth.peek();
	const endpoints = readBootstrapEndpoints();
	const doRelay = probes.relay ?? ((url) => probeRelayRoundTrip(url, { timeoutMs: PROBE_TIMEOUT_MS }));
	const doBlossom = probes.blossom ?? ((url) => probeBlossom(url, { timeoutMs: PROBE_TIMEOUT_MS }));
	const stale = () => mine !== run;
	const [relay, blossomOnce] = await Promise.all([
		withRetry(() => doRelay(endpoints.relayUrl), { attempts: 2, delayMs: 700, isCancelled: stale }),
		withRetry(() => doBlossom(endpoints.blossomUrl), { attempts: 2, delayMs: 700, isCancelled: stale }),
	]);
	if (stale()) return startHealth.peek();
	const blossom = await warmIfSlow(blossomOnce, () => doBlossom(endpoints.blossomUrl), { isCancelled: stale });
	if (stale()) return startHealth.peek();
	startHealth.value = { ...startHealth.peek(), relay: rowFromProbe(relay), blossom: rowFromProbe(blossom) };
	return startHealth.peek();
}

// Экран закрыли — результат уже не нужен.
export function cancelStartHealth() {
	run++;
}
