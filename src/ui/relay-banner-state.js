// Баннер связи смотрит на сопряжённый релей, а не на максимум пула.
// Официальный релей может быть subscribed, пока остров уже отвалился:
// агрегат при этом остаётся «в сети», и сайдбар молчит. Без пары — как раньше, агрегат.

import { normalizeRelayUrl } from "../core/transport/relay-activity.js";

export function relayStateForBanner(poolState, members, pairedRelayUrl) {
	const want = normalizeRelayUrl(pairedRelayUrl);
	if (!want) return poolState;
	const member = (members ?? []).find((m) => normalizeRelayUrl(m?.url) === want);
	if (!member) return "disconnected";
	return member.state || "disconnected";
}
