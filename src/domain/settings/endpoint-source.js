// Источник запасных адресов relay для транспортного слоя: берёт relayCandidates из config.json
// (runtime-config.js) и отдаёт реестру адресов (core/transport/endpoint-candidates.js).
// Ключ — канонический адрес в нормализованном виде (как relay-activity.normalizeRelayUrl).
import { setCandidateSource } from "../../core/transport/endpoint-candidates.js";
import { getRuntimeConfig } from "./runtime-config.js";

export function candidatesFromConfig(key) {
	const map = getRuntimeConfig().relayCandidates;
	return map && Array.isArray(map[key]) ? map[key] : null;
}

// Идемпотентно: вызывается при входе и при открытии комнаты; список читается лениво,
// поэтому config.json, загруженный позже, подхватывается без повторной установки.
export function installCandidateSource() {
	setCandidateSource(candidatesFromConfig);
}
