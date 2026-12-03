// Проверка трёх сервисов (relay, Blossom, TURN) — ОДИН общий владелец на всё приложение.
// Раньше пробы жили в хуке боковой панели (services-status-panel.jsx): нет панели — нет проверок
// и нет записей «Сервисы» в журнале состояний, а второй потребитель (плитка «Сервисы» экрана
// диагностики) запустил бы вторые пробы. Теперь пробы запускает acquireServiceHealth() со
// счётчиком владельцев: первый запускает, последний останавливает, сколько бы потребителей ни
// было — проба каждого сервиса одна. Состояние — сигнал serviceHealth, его читают панель и экран.
//
// Каждая проба: WebSocket/HTTP/ICE (endpoint-health.js), гистерезис провалов
// (service-health-state.js), без пробы поверх живой передачи. Смена статуса — запись журнала.
import { readBootstrapEndpoints, resolveCallIceServers, hasTurnAuthKey, onTurnAuthKeyChange, effectiveTurnCredentialsUrl, readCustomServer, selfHostedTurnActive } from "../../domain/settings/bootstrap-endpoints.js";
import { loadRuntimeConfig } from "../../domain/settings/runtime-config.js";
import { probeRelay, probeBlossom, probeIce, RELAY_PROBE_TIMEOUT_MS, ICE_PROBE_TIMEOUT_MS } from "../../core/transport/endpoint-health.js";
import { transportUrlFor } from "../../core/transport/endpoint-candidates.js";
import { installCandidateSource } from "../../domain/settings/endpoint-source.js";
import { isRelayLive, normalizeRelayUrl } from "../../core/transport/relay-activity.js";
import { isBlossomBusy } from "../../core/transport/blossom-activity.js";
import { DEFAULT_FAIL_THRESHOLD } from "../components/service-health-state.js";
import { serviceHealth, startHealthRunner, acquireHealthOwners } from "./service-health-core.js";

import { getRelayMembers } from "./transport.js";
import { callState } from "./call.js";
export { serviceHealth, startHealthRunner, serviceHealthOwnerCount, requestServiceRecheck, SERVICE_KINDS, POLL_MS, OBSERVE_MS } from "./service-health-core.js";

// Состояние основного соединения пула с этим relay (undefined — relay не в пуле).
function relayMemberState(url) {
	const want = normalizeRelayUrl(url);
	return getRelayMembers().find((m) => normalizeRelayUrl(m.url) === want)?.state;
}

// Идёт звонок: проба TURN — лишняя аллокация поверх медиапотока на том же канале.
function isCallActive() {
	const name = callState.value?.name;
	return Boolean(name) && name !== "IDLE" && name !== "ENDED";
}

function startAll() {
	installCandidateSource();
	const endpoints = readBootstrapEndpoints();
	const onState = (kind) => (next) => {
		serviceHealth.value = { ...serviceHealth.peek(), [kind]: next };
	};
	// Relay и TURN — тот же гистерезис, что Blossom (2026-10-21: на медленном канале прод
	// показывал «недоступен», хотя сообщения шли): порог 2 провала, проба 8 с, без пробы
	// поверх живой передачи файлов; relay с открытым сокетом и идущими кадрами не краснеет.
	// Задержка relay (решение пользователя 2026-10-22): замер ТОЛЬКО на экране «Диагностика» — при
	// открытии и по «Замерить снова»; фоновых проб relay нет вовсе (все клиенты раз в 45 с — лишняя
	// нагрузка на сервер). Между замерами статус — по своему основному сокету, без сети: открыт и
	// кадры идут — ok (с последним замеренным числом), закрыт — после порога «недоступен».
	const relayAlive = () => isRelayLive(endpoints.relayUrl, { state: relayMemberState(endpoints.relayUrl) });
	const relayObserve = () => (relayAlive() ? "alive" : relayMemberState(endpoints.relayUrl) === "disconnected" ? "down" : null);
	const stops = [
		startHealthRunner("relay", () => probeRelay(transportUrlFor(endpoints.relayUrl), { timeoutMs: RELAY_PROBE_TIMEOUT_MS }), null, {
			failThreshold: DEFAULT_FAIL_THRESHOLD,
			manual: true,
			observe: relayObserve,
			isAlive: relayAlive,
		}, { onState: onState("relay") }),
		startHealthRunner("blossom", () => probeBlossom(endpoints.blossomUrl), null, { failThreshold: DEFAULT_FAIL_THRESHOLD, isBusy: isBlossomBusy }, { onState: onState("blossom") }),
		startHealthRunner("turn", async () => {
			// Без явного дожидания config.json первая проба ICE после логина ушла бы
			// в ветку "нет TURN-кредов" молча (getRuntimeConfig() ещё пуст).
			if (!effectiveTurnCredentialsUrl() && !readCustomServer()) {
				await loadRuntimeConfig();
			}
			// Учётки TURN выдаются по подписи ключом сеанса, а он появляется только в конце
			// connect(). До ключа это не «недоступен», а «проверка…»; пришёл ключ — проверяем сразу.
			// Свой TURN ходит с токеном пейринга, ключ сеанса ему не нужен.
			if (!selfHostedTurnActive() && effectiveTurnCredentialsUrl() && !hasTurnAuthKey()) {
				return { pending: true };
			}
			const resolved = await resolveCallIceServers();
			if (resolved.turn === "no-key") return { pending: true };
			return probeIce(resolved.iceServers ?? resolved, { timeoutMs: ICE_PROBE_TIMEOUT_MS });
		}, onTurnAuthKeyChange, { failThreshold: DEFAULT_FAIL_THRESHOLD, isBusy: () => isBlossomBusy() || isCallActive() }, { onState: onState("turn") }),
	];
	return () => stops.forEach((stop) => stop());
}

// Взять проверки сервисов (вызывать из useEffect и вернуть результат как очистку): первый
// владелец запускает пробы, последний останавливает; повторное освобождение — без эффекта.
export function acquireServiceHealth() {
	return acquireHealthOwners(startAll);
}
