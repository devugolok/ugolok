// Строка «Свой TURN»: служба из /status, иначе следы живого TURN.
// NAY-154: в статусе агента coturn может не быть (compose ps отдал JSON-массив,
// поле названо Name, карточка ещё не перечитала /status), а креды уже выданы
// и голос уже шёл через этот TURN.

import { connectedMediaPathView } from "../calls/call-media-path.js";

function serviceLabel(entry) {
	if (!entry || typeof entry !== "object") return "";
	return String(entry.Service || entry.service || entry.Name || entry.name || "").toLowerCase();
}

export function findCoturnService(services) {
	for (const entry of Array.isArray(services) ? services : []) {
		const label = serviceLabel(entry);
		if (label === "coturn" || label.includes("coturn")) return entry;
	}
	return null;
}

export function turnServiceView({ services, turnSnap, mediaPath, ownHosts } = {}) {
	const coturn = findCoturnService(services);
	if (coturn) {
		const state = String(coturn.State || coturn.state || "");
		return {
			key: "profile.selfHosted.turnService",
			vars: { state },
			down: Boolean(state && state !== "running"),
		};
	}
	const ownCall = connectedMediaPathView(mediaPath, ownHosts).key === "profile.selfHosted.turnMediaRelayOwn";
	if (ownCall) return { key: "profile.selfHosted.turnServiceFromCall" };
	if (turnSnap?.active && turnSnap.status === "ok") return { key: "profile.selfHosted.turnServiceFromCreds" };
	return { key: "profile.selfHosted.turnServiceMissing" };
}
