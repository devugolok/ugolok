import { signal } from "@preact/signals";
import ru from "../i18n/locales/ru.json" with { type: "json" };
import en from "../i18n/locales/en.json" with { type: "json" };
import es from "../i18n/locales/es.json" with { type: "json" };
import de from "../i18n/locales/de.json" with { type: "json" };
import ja from "../i18n/locales/ja.json" with { type: "json" };
import fr from "../i18n/locales/fr.json" with { type: "json" };
import pt from "../i18n/locales/pt.json" with { type: "json" };
import it from "../i18n/locales/it.json" with { type: "json" };
import nl from "../i18n/locales/nl.json" with { type: "json" };
import pl from "../i18n/locales/pl.json" with { type: "json" };
import tr from "../i18n/locales/tr.json" with { type: "json" };
import zh from "../i18n/locales/zh.json" with { type: "json" };
import { SUPPORTED_LOCALES, DEFAULT_LOCALE, detectSystemLocale } from "../../domain/settings/locale-detection.js";
import { isRetiredKeyWelcomeError } from "../../domain/messaging/welcome-error.js";

export { SUPPORTED_LOCALES, DEFAULT_LOCALE, detectSystemLocale };

const DICTIONARIES = { ru, en, es, de, ja, fr, pt, it, nl, pl, tr, zh };

export const currentLocale = signal(detectSystemLocale());

export function setLocale(code) {
	currentLocale.value = DICTIONARIES[code] ? code : DEFAULT_LOCALE;
}

function lookup(dict, key) {
	return key.split(".").reduce((node, segment) => (node && typeof node === "object" ? node[segment] : undefined), dict);
}

function interpolate(str, vars) {
	if (!vars) return str;
	return str.replace(/\{\{(\w+)\}\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

export function t(key, vars) {
	const value = lookup(DICTIONARIES[currentLocale.value], key) ?? lookup(DICTIONARIES[DEFAULT_LOCALE], key);
	if (value === undefined) {
		console.warn(`i18n: отсутствует перевод для ключа "${key}"`);
		return key;
	}
	return interpolate(value, vars);
}

// Blossom ответил 404 на чтение: байтов на сервере нет (их «освободили» с сервера или блоб пропал).
// Показывать сырое «Blossom download failed: 404» человеку незачем.
export function isBlobGone(err) {
	const msg = String(err?.message ?? "");
	return /Blossom/i.test(msg) && (err?.status === 404 || /failed: 404|получен 404/.test(msg));
}

// Этап 65 — доменные ошибки (DomainError/PreconditionError/
// SelfHostedFingerprintMismatchError) несут key/params РЯДОМ с message
// (см. domain/errors.js) — единая точка для UI-катч-блоков экранов вместо
// разбросанного err?.message || String(err). key есть -> перевод в текущей
// локали; key нет (ошибка не из "переводимого" списка — например, чужой
// текст от relay) -> message как раньше, без изменений в поведении.
// PublisherError — нижний слой (core/transport/publisher.js): .message русский и для журнала,
// человеку его не показывают. Код различает два случая, у них разные фразы:
// timeout — сокет ещё считался живым, OK не пришёл; disconnected — сокет уже закрыт.
const PUBLISHER_ERROR_KEYS = {
	timeout: "errors.publishTimeout",
	disconnected: "errors.connectionLost",
};

export function errorMessage(err) {
	if (err?.key) return t(err.key, err.params);
	if (err?.name === "PublisherError" && PUBLISHER_ERROR_KEYS[err.code]) return t(PUBLISHER_ERROR_KEYS[err.code]);
	if (isBlobGone(err)) return t("errors.blobGone");
	// Страховка: joinGroup бросает сырой английский текст библиотеки. Даже если
	// вызывающий не обернул его в DomainError, человеку не показываем "No matching secret found".
	if (isRetiredKeyWelcomeError(err)) return t("errors.welcomeForRetiredKey");
	return err?.message || String(err);
}

const PLURAL_RULES_CACHE = {};
function getPluralRules(locale) {
	if (!PLURAL_RULES_CACHE[locale]) PLURAL_RULES_CACHE[locale] = new Intl.PluralRules(locale);
	return PLURAL_RULES_CACHE[locale];
}

// Ключ -> объект CLDR-категорий ({one, few, many, other, ...}), не готовая
// строка (см. i18n locale-файлы, узел "repliesCount" и т.п.) — русский/
// польский различают one/few/many/other, большинство языков — только
// one/other, часть (ja/zh) не различают вовсе (везде "other"). Категория
// выбирается Intl.PluralRules(locale) — правильные CLDR-правила для КАЖДОГО
// языка "из коробки", без ручного переноса грамматики (см. CONTRACTS.md,
// этап 64: pluralizeReplies было единственной ad-hoc реализацией на весь
// проект, только под русский — заменено на generic-механизм).
export function tPlural(key, count, vars) {
	const category = getPluralRules(currentLocale.value).select(count);
	const node = lookup(DICTIONARIES[currentLocale.value], key) ?? lookup(DICTIONARIES[DEFAULT_LOCALE], key);
	if (node === undefined || typeof node !== "object") {
		console.warn(`i18n: отсутствует перевод для ключа множественного числа "${key}"`);
		return key;
	}
	const template = node[category] ?? node.other;
	return interpolate(template, { count, ...vars });
}
