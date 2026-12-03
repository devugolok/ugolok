// Статусы проверок экрана «Диагностика» и строки отчёта — отдельно от экрана, чтобы их можно
// было проверить тестом без браузера.
//
// Раньше каждая проверка возвращала готовую русскую строку, а цвет точки угадывался по её
// началу (startsWith("ok"/"ошибка")). Это ломалось при переводе и не давало показать текст на
// языке интерфейса. Теперь статус — объект: kind задаёт цвет, текст переводится при показе.
import { t } from "../signals/i18n.js";

export const checking = () => ({ kind: "checking" });
export const ok = (detail) => ({ kind: "ok", detail });
// Успех с переводимым текстом (например «открыта, таблиц: 70»).
export const okText = (key, params) => ({ kind: "ok", key, params });
// Нейтральное состояние: «не запускалась», «пропущено (dev-сборка)», «не поддерживается».
export const muted = (key, params) => ({ kind: "muted", key, params });
// Ход проверки: «подключение…», «синхронизация…».
export const progress = (key, params) => ({ kind: "checking", key, params });
// Ошибка: из исключения (текст как есть) или из ключа перевода.
// Исключение с ключом перевода (checkError ниже, DomainError) — тоже переводится при показе.
export const fail = (errOrKey, params) =>
	typeof errOrKey === "string" && errOrKey.startsWith("diagnostics.")
		? { kind: "error", key: errOrKey, params }
		: typeof errOrKey?.key === "string" && /^(diagnostics|errors)\./.test(errOrKey.key)
			? { kind: "error", key: errOrKey.key, params: errOrKey.params }
			: { kind: "error", message: errOrKey?.message || String(errOrKey) };
// Успех самопроверки с переводимой подробностью: «ок (тестовый вектор NIP-06)».
export const okDetailKey = (detailKey) => ({ kind: "ok", detailKey });
// Провал самопроверки: исключение с ключом перевода (diagnostics.selfCheck.*), текст — на языке
// интерфейса в момент показа; message — ключ (для консоли).
export function checkError(key, params) {
	const err = new Error(key + (params ? " " + JSON.stringify(params) : ""));
	err.key = key;
	err.params = params;
	return err;
}

// Service Worker на экране «Диагностика» — только ЧТЕНИЕ уже существующей регистрации
// (getRegistration / ready). Регистрирует SW один main.jsx при запуске; раньше экран делал свой
// register() при каждом открытии — лишняя проверка service-worker.js на сервере и, при новой
// версии на сервере, запуск обновления (а с ним и перезагрузки вкладки) просто от захода на экран.
export const SW_READY_WAIT_MS = 5000;
export async function readServiceWorkerStatus(container, { waitMs = SW_READY_WAIT_MS } = {}) {
	let reg = await container.getRegistration();
	if (!reg && container.ready) {
		// main.jsx мог ещё не успеть зарегистрировать — ждём готовности, но не вечно.
		reg = await Promise.race([container.ready, new Promise((resolve) => setTimeout(() => resolve(null), waitMs))]);
	}
	if (!reg) return fail("diagnostics.status.swNotRegistered");
	return okText("diagnostics.status.swRegistered", { state: { key: "diagnostics.status.swState." + (reg.active ? "active" : reg.installing ? "installing" : "waiting") } });
}

// Параметр вида { key } — тоже ключ перевода (например, состояние Service Worker).
function translateParams(params) {
	if (!params) return params;
	return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, v && typeof v === "object" && typeof v.key === "string" ? t(v.key) : v]));
}

export function statusText(s) {
	if (!s) return "";
	if (s.params) s = { ...s, params: translateParams(s.params) };
	if (s.kind === "error") return t("diagnostics.status.error", { message: s.key ? t(s.key, s.params) : s.message });
	if (s.key) return t(s.key, s.params);
	if (s.kind === "checking") return t("diagnostics.status.checking");
	if (s.kind === "ok") return t("diagnostics.status.okDetail", { detail: s.detailKey ? t(s.detailKey) : (s.detail ?? "") });
	return "";
}

const TONE = { ok: "var(--good)", error: "var(--bad)", checking: "var(--muted)", muted: "var(--muted)" };
export function statusTone(s) {
	return TONE[s?.kind] ?? "var(--muted)";
}

// Строка из нескольких проверок («Ключи»: NIP-06 и хранилище ключей) красится по худшей:
// раньше цвет брался только из второй, и провал первой оставался зелёным.
const RANK = { error: 3, checking: 2, muted: 1, ok: 0 };
export function worstStatus(...list) {
	return list.reduce((worst, s) => ((RANK[s?.kind] ?? 2) > (RANK[worst?.kind] ?? 2) ? s : worst));
}

// Сводный статус транспорта (supervisor.js, transportStatus) → подпись и цвет. «На связи» — только
// когда вход завершён: раньше экран показывал зелёное реле и при прерванном входе.
const GOOD_TRANSPORT = new Set(["online", "syncing", "sending"]);
export function transportTone(status) {
	if (GOOD_TRANSPORT.has(status)) return "good";
	if (status === "offline") return "bad";
	return "warn";
}
export function transportLabel(status) {
	return t(`diagnostics.transport.${status}`);
}

// Время записи журнала загрузки: секунды от запуска приложения, с подписью единицы.
export function bootLineTime(line) {
	return t("diagnostics.bootLogAt", { s: (line.at / 1000).toFixed(2) });
}
export function bootLineText(line) {
	return line.key ? t(line.key, line.params) : line.message;
}

function pad(n, w = 2) {
	return String(n).padStart(w, "0");
}
// Местное время ЧЧ:ММ:СС.ммм. Раньше в отчёте было toISOString() — UTC, на 3 часа меньше
// московского, и сопоставить переходы автоматов с жалобой «в 14:05 не отправилось» было трудно.
export function localClock(ms) {
	const d = new Date(ms);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

// Автоматы транспорта (docs/fsm.md) для «Скопировать отчёт»: состояния и последние переходы.
export function transportMachineLines(m, perMachine = 10) {
	const tail = (name, h) => h.slice(-perMachine).map((e) => `  ${localClock(e.at)} ${name} ${e.from} --${e.event}--> ${e.to}${e.kind === "transition" ? "" : ` (${e.kind})`}`);
	const offset = -new Date().getTimezoneOffset();
	const zone = `UTC${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
	return [
		`transport ${m.status}: relay=${m.relay.state} login=${m.login.state} outbox=${m.outbox.state} (time ${zone})`,
		...tail("relay", m.relay.history),
		...tail("login", m.login.history),
		...tail("outbox", m.outbox.history),
	];
}

// Реле самопроверки — то, к которому подключён аккаунт (первое в пуле), а не первое из сборки:
// после смены реле в настройках проверка иначе гоняла чужой сервер.
export function selfCheckRelayUrl(members, defaults) {
	return members[0]?.url ?? defaults[0] ?? "ws://127.0.0.1:7777";
}
