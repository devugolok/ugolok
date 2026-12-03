// Куда попасть сразу после входа и что считать корнем «Назад».
// Сохранённый выбор — homePlace в настройках. Действующий корень может
// отличаться: пустые подписки возвращают в чаты, пока список снова не появится.
import { listSubscribedChannels } from "../../domain/content/channel.js";
import { effectiveHomeKind, isHomePlace, normalizeHomePlace, placeForHome } from "../../domain/settings/home-place.js";
import { goTo, noteSavedHome, place, setSessionHome } from "./place.js";

let landedFor = null;
let holdNavigation = false;

export function sessionHomeLanded(ownerPubkey) {
	return landedFor === ownerPubkey;
}

export function resetSessionHomeLanding() {
	landedFor = null;
}

// Звонок «Принять» не должен уводить с экрана звонка на домашнюю.
export function setHomeNavigationHold(hold) {
	holdNavigation = hold === true;
}

export async function landOnSessionHome(ownerPubkey, dbKey, settings, { force = false, navigate = true } = {}) {
	const saved = normalizeHomePlace(settings?.homePlace);
	noteSavedHome(saved);
	let subscriptionsEmpty = false;
	if (saved === "subscriptions") {
		try {
			const list = await listSubscribedChannels(ownerPubkey, dbKey);
			subscriptionsEmpty = list.length === 0;
		} catch {
			subscriptionsEmpty = true;
		}
	}
	const kind = effectiveHomeKind(saved, { subscriptionsEmpty });
	setSessionHome(kind);
	landedFor = ownerPubkey;
	if (!navigate || holdNavigation) return kind;
	const current = place.value;
	const untouched = !current || (current.kind === "chat" && current.id == null);
	if (!force && !untouched) return kind;
	if (!isHomePlace(current, kind)) goTo(placeForHome(kind));
	return kind;
}
