// Тестовые ключи и подпись config. Ключи создаются в памяти на время теста и нигде не сохраняются.
import { generateKeyPairSync } from "node:crypto";
import { buildSignedText, publicRawOf } from "../../scripts/sign-config.mjs";
import { bytesToHex, kidOf } from "../../src/domain/settings/signed-config.js";

export function makeKey(role = "primary") {
	const { privateKey } = generateKeyPairSync("ed25519");
	const pub = publicRawOf(privateKey);
	return { role, privateKey, pub, kid: kidOf(pub), pubHex: bytesToHex(pub) };
}

export function clientKeys(...keys) {
	return keys.map((k) => ({ kid: k.kid, role: k.role, pub: k.pub }));
}

export const NOW = Date.UTC(2026, 9, 27, 12, 0, 0);
const SEC = Math.floor(NOW / 1000);

export function makePayload(overrides = {}) {
	return {
		format: 1,
		audience: "ugolok.tech",
		seq: 5,
		issuedAt: SEC - 3600,
		expiresAt: SEC - 3600 + 60 * 86400,
		config: { instanceName: "ugolok.tech", relays: ["wss://relay.ugolok.tech"] },
		configMirrors: [],
		revokedKids: [],
		...overrides,
	};
}

export function signText(key, overrides = {}) {
	return buildSignedText(makePayload(overrides), key.privateKey).text;
}

// Меняет один байт payload, оставляя подпись прежней.
export function tamper(text) {
	const env = JSON.parse(text);
	const i = Math.floor(env.payload.length / 2);
	const c = env.payload[i] === "A" ? "B" : "A";
	env.payload = env.payload.slice(0, i) + c + env.payload.slice(i + 1);
	return JSON.stringify(env);
}
