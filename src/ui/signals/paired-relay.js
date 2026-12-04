// Канонический адрес релея острова в этой сессии. Домен настроек сюда не
// импортируется: сигнал ставит вход и экран сопряжения.
import { signal } from "@preact/signals";
import { normalizeRelayUrl } from "../../core/transport/relay-activity.js";
import { setRequireSessionPresence } from "../../domain/messaging/peer-presence.js";

export const pairedRelayUrl = signal("");
// Состав пула. Агрегат connState не падает, когда молчит только остров,
// поэтому баннер подписан сюда, а не на фасад транспорта.
export const relayMembers = signal([]);

export function setPairedRelayUrl(url) {
	pairedRelayUrl.value = url || "";
	// Пока сопряжены, last seen кормит только kind 20078 с этого релея.
	setRequireSessionPresence(!!pairedRelayUrl.value);
}

export function pairedMemberState() {
	const url = pairedRelayUrl.value;
	if (!url) return "";
	const want = normalizeRelayUrl(url);
	const member = (relayMembers.value ?? []).find((item) => normalizeRelayUrl(item?.url) === want);
	return member?.state || "disconnected";
}

// Сокет острова в фазе, где send() уже не бросает. authenticating тоже:
// незащищённый kind 20075/20078 пишется без AUTH.
export function pairedMemberOpen() {
	if (!pairedRelayUrl.value) return true;
	const state = pairedMemberState();
	return state === "connected" || state === "subscribed" || state === "authenticating";
}

// Нет сопряжения — событие с любого релея, как раньше. Есть — только остров:
// OK официального релея не означает, что сессия на инстансе.
export function eventFromPairedRelay(sourceUrl, pairedUrl = pairedRelayUrl.value) {
	if (!pairedUrl) return true;
	if (!sourceUrl) return false;
	return normalizeRelayUrl(sourceUrl) === normalizeRelayUrl(pairedUrl);
}
