// Вшитые публичные ключи подписи config (две штуки: primary и backup). Публичный ключ — не секрет,
// лежит в репозитории: deploy/config-keys.json → vite define __BUILD_CONFIG_KEYS__ (vite.config.js).
// Запись с "placeholder": true — заглушка до того, как владелец создаст ключи (scripts/sign-config.mjs keygen);
// такие записи клиент игнорирует, и пока настоящих ключей нет, подписанный слой выключен.
import { BUILD_CONFIG_KEYS } from "../../config.js";
import { hexToBytes, kidOf } from "./signed-config.js";

export function parseConfigKeys(raw) {
	const out = [];
	if (!Array.isArray(raw)) return out;
	for (const entry of raw) {
		if (!entry || entry.placeholder === true || typeof entry.pub !== "string") continue;
		let pub;
		try {
			pub = hexToBytes(entry.pub);
		} catch {
			continue;
		}
		if (pub.length !== 32) continue;
		const role = entry.role === "backup" ? "backup" : "primary";
		const kid = kidOf(pub);
		if (out.some((k) => k.kid === kid)) continue;
		out.push({ kid, role, pub });
	}
	return out.slice(0, 4);
}

let embedded;
export function getEmbeddedKeys() {
	embedded ??= parseConfigKeys(BUILD_CONFIG_KEYS);
	return embedded;
}
