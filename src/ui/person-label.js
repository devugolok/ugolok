// Имя человека в интерфейсе. profile === null — реле ответило и kind 0 нет:
// не показываем голый усечённый npub и не делаем вид, что имя «ещё грузится».
// profile === undefined — ещё не спрашивали или запрос упал: короткий npub,
// повторная загрузка остаётся на совести вызывающего.
import { shortPubkey } from "./format.js";
import { t } from "./signals/i18n.js";

export function personLabel(pubkey, profile) {
	const named = profile?.name?.trim();
	if (named) return { text: named, isNpub: false };
	const npub = shortPubkey(pubkey);
	if (profile === null || (profile && !named)) return { text: t("identity.noProfile", { npub }), isNpub: true };
	return { text: npub, isNpub: true };
}
