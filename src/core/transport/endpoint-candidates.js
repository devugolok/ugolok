// Выбор транспортного адреса relay: «запасные адреса» одного и того же сервера.
//
// Канонический адрес relay (wss://relay.ugolok.tech) остаётся его ИМЕНЕМ везде:
// в NIP-42 AUTH (strfry сверяет тег relay со своим auth.serviceUrl), в курсорах
// синхронизации, в списках kind 10002/10050 и в интерфейсе. Кандидаты меняют
// только то, КУДА открывается сокет: другой хост или нестандартный порт за тем же
// strfry (обратный прокси, не копия — личные события между relay не зеркалятся).
//
// Модуль без DOM и без сети: селектор (порядок, пауза после сбоя, память о рабочем
// адресе), хранилище памяти в localStorage и реестр «канонический адрес → селектор».
// Сокет открывает relay-pool.js, пробу primary раз в 5 минут запускает ensureReprobe().
import { normalizeRelayUrl } from "./relay-activity.js";

export const ENDPOINT_HEALTH_KEY = "ugolok.endpointHealth.v1";
export const COOLDOWN_BASE_MS = 30_000;
// Потолок паузы для упавшего адреса. Дольше нельзя: «сеть моргнула» не должна
// прятать основной адрес на часы (память переживает перезапуск приложения).
export const COOLDOWN_MAX_MS = 30 * 60_000;
export const MAX_CANDIDATES = 6;
export const DEFAULT_CONNECT_TIMEOUT_MS = 6000;
// Через сколько после open соединение без единого кадра считается мёртвым
// (чёрная дыра за рукопожатием): шлём пульс раньше обычных 25 с.
export const FIRST_FRAME_PROBE_MS = 4000;
export const QUICK_NEXT_CANDIDATE_MS = 250;
export const REPROBE_INTERVAL_MS = 5 * 60_000;
const REPROBE_SUCCESSES = 2;
const STATE_TTL_MS = 24 * 60 * 60_000;

// Кандидат: только ws/wss, без логина, без фрагмента; нормализация как у relay-activity.
export function parseCandidateUrl(raw) {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 512) return null;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "ws:" && url.protocol !== "wss:") return null;
		if (url.username || url.password || url.hash) return null;
		const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
		return url.protocol + "//" + url.host + path + url.search;
	} catch {
		return null;
	}
}

// Сырой объект из config.json → { "<канонический>": ["wss://…", …] }; мусор отбрасывается,
// канонический адрес в списке всегда первый (его там могли не указать), без повторов.
export function sanitizeCandidateMap(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out = {};
	for (const [key, value] of Object.entries(raw)) {
		const canonical = parseCandidateUrl(key);
		if (!canonical || !Array.isArray(value)) continue;
		const seen = new Set([normalizeRelayUrl(canonical)]);
		const list = [canonical];
		for (const item of value) {
			const url = parseCandidateUrl(item);
			if (!url) continue;
			const id = normalizeRelayUrl(url);
			if (seen.has(id)) continue;
			seen.add(id);
			list.push(url);
			if (list.length >= MAX_CANDIDATES) break;
		}
		if (list.length > 1) out[normalizeRelayUrl(canonical)] = list;
	}
	return out;
}

function defaultStorage() {
	try {
		const ls = globalThis.localStorage;
		if (ls && typeof ls.getItem === "function") return ls;
	} catch {
		// node --test, запрещённое хранилище
	}
	return null;
}

function isOffline() {
	try {
		return typeof navigator !== "undefined" && navigator.onLine === false;
	} catch {
		return false;
	}
}

export function cooldownMs(fails) {
	if (fails <= 0) return 0;
	return Math.min(COOLDOWN_BASE_MS * 2 ** (fails - 1), COOLDOWN_MAX_MS);
}

// Реестр: источник списков (config.json) + память о здоровье адресов + селекторы по relay.
export function createEndpointRegistry({ storage, now = () => Date.now() } = {}) {
	let source = null;
	let mem = null; // { v:1, relays: { [canonKey]: { lastGood, at, cand: { [candKey]: {fails, failedUntil, lastOkAt, lastMs, lastFailAt, lastReason} } } } }
	const selectors = new Map();
	const listeners = new Set();
	const reprobe = { timer: null, probe: null, streak: new Map(), lastRunAt: 0, running: false, cleanup: null };

	function store() {
		return storage === undefined ? defaultStorage() : storage;
	}

	function load() {
		if (mem) return mem;
		mem = { v: 1, relays: {} };
		try {
			const raw = store()?.getItem(ENDPOINT_HEALTH_KEY);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed && parsed.v === 1 && parsed.relays && typeof parsed.relays === "object") {
					for (const [k, v] of Object.entries(parsed.relays)) {
						if (v && typeof v === "object" && typeof v.at === "number" && now() - v.at <= STATE_TTL_MS) mem.relays[k] = v;
					}
				}
			}
		} catch {
			// битая память — начинаем с нуля
		}
		return mem;
	}

	function persist() {
		try {
			store()?.setItem(ENDPOINT_HEALTH_KEY, JSON.stringify(load()));
		} catch {
			// квота/запрет — память только в процессе
		}
	}

	function notify() {
		for (const fn of [...listeners]) {
			try {
				fn();
			} catch {
				// слушатель не ломает выбор адреса
			}
		}
	}

	function relayState(key) {
		const m = load();
		if (!m.relays[key]) m.relays[key] = { lastGood: "", at: now(), cand: {} };
		return m.relays[key];
	}

	function candidatesFor(key) {
		let raw;
		try {
			raw = source ? source(key) : undefined;
		} catch {
			raw = undefined;
		}
		if (!Array.isArray(raw) || raw.length < 2) return [];
		return raw;
	}

	function createSelector(key, canonicalRaw) {
		let active = "";
		let lastPick = "";

		function entry(id) {
			const st = relayState(key);
			if (!st.cand[id]) st.cand[id] = { fails: 0, failedUntil: 0, lastOkAt: 0, lastMs: null, lastFailAt: 0, lastReason: "" };
			return st.cand[id];
		}
		function list() {
			return candidatesFor(key).map((url) => ({ url, id: normalizeRelayUrl(url) }));
		}
		function isCooling(id) {
			return entry(id).failedUntil > now();
		}
		// Порядок: сначала адреса без свежих сбоев (в порядке списка), потом с сбоями;
		// на паузе — вне очереди, пока есть что пробовать.
		function ready() {
			const all = list().filter((c) => !isCooling(c.id));
			return [...all.filter((c) => entry(c.id).fails === 0), ...all.filter((c) => entry(c.id).fails > 0)];
		}
		function outward(c) {
			return c.id === key ? canonicalRaw : c.url;
		}

		return {
			canonical: canonicalRaw,
			key,
			active: () => active,
			isActive: () => list().length > 1,
			candidateCount: () => list().length,
			// Следующий адрес для new WebSocket(). cycle — Set соединения-вызывающего (у каждого
			// соединения свой круг, иначе one-shot и основной сокет сбивали бы друг друга).
			// Полный круг без успеха — начинаем заново.
			pick(cycle = new Set()) {
				const tried = cycle;
				const all = list();
				if (all.length < 2) return canonicalRaw;
				const r = ready();
				let choice;
				const untried = r.filter((c) => !tried.has(c.id));
				if (untried.length > 0) choice = untried[0];
				else if (r.length > 0) {
					tried.clear();
					choice = r[0];
				} else {
					// Все на паузе — ждать нельзя, берём тот, у кого пауза кончается раньше.
					tried.clear();
					choice = [...all].sort((a, b) => entry(a.id).failedUntil - entry(b.id).failedUntil)[0];
				}
				tried.add(choice.id);
				lastPick = choice.id;
				return outward(choice);
			},
			// Остался ли непробованный адрес в текущем круге (тогда следующая попытка — без паузы).
			hasUntried(cycle = new Set()) {
				return ready().some((c) => !cycle.has(c.id));
			},
			reportOk(url, ms) {
				const id = normalizeRelayUrl(url);
				const e = entry(id);
				e.fails = 0;
				e.failedUntil = 0;
				e.lastOkAt = now();
				e.lastMs = typeof ms === "number" ? Math.round(ms) : null;
				e.lastReason = "";
				const st = relayState(key);
				st.lastGood = id;
				st.at = now();
				active = id;
				persist();
				notify();
			},
			reportFail(url, reason = "") {
				// Нет сети вообще — виноват не адрес: память о нём не портим.
				if (isOffline()) return;
				const id = normalizeRelayUrl(url);
				const e = entry(id);
				e.fails += 1;
				e.failedUntil = now() + cooldownMs(e.fails);
				e.lastFailAt = now();
				e.lastReason = String(reason).slice(0, 40);
				relayState(key).at = now();
				if (active === id) active = "";
				persist();
				notify();
			},
			// Соединение закрылось/сменилось: «текущего» адреса больше нет.
			clearActive(url) {
				const id = normalizeRelayUrl(url);
				if (active === id) {
					active = "";
					notify();
				}
			},
			// Для вкладки «Диагностика»: все адреса с состоянием.
			snapshot() {
				const st = relayState(key);
				return {
					canonical: canonicalRaw,
					via: active || "",
					lastGood: st.lastGood || "",
					lastPick,
					candidates: list().map((c, i) => {
						const e = entry(c.id);
						const cooling = e.failedUntil > now();
						return {
							url: outward(c),
							primary: i === 0,
							current: active === c.id,
							state: active === c.id ? "active" : cooling ? "cooldown" : e.fails > 0 ? "failed" : e.lastOkAt ? "ok" : "unknown",
							fails: e.fails,
							failedUntil: e.failedUntil,
							lastOkAt: e.lastOkAt,
							lastMs: e.lastMs,
							lastReason: e.lastReason,
						};
					}),
				};
			},
			// Основной адрес (первый в списке) и признак «сидим на запасном».
			primary: () => {
				const l = list();
				return l.length > 1 ? outward(l[0]) : "";
			},
			onBackup: () => {
				const l = list();
				return l.length > 1 && (active ? active !== l[0].id : entry(l[0].id).fails > 0);
			},
			// Проба основного адреса дважды подряд успешна — снять паузу (рабочий сокет не трогаем).
			noteProbe(ok) {
				const l = list();
				if (l.length < 2) return;
				const id = l[0].id;
				if (!ok) {
					reprobe.streak.set(key, 0);
					return;
				}
				const n = (reprobe.streak.get(key) ?? 0) + 1;
				reprobe.streak.set(key, n);
				if (n >= REPROBE_SUCCESSES) {
					const e = entry(id);
					e.fails = 0;
					e.failedUntil = 0;
					reprobe.streak.set(key, 0);
					persist();
					notify();
				}
			},
			resetMemory() {
				const st = relayState(key);
				st.cand = {};
				st.lastGood = "";
				persist();
				notify();
			},
		};
	}

	const api = {
		setSource(fn) {
			source = typeof fn === "function" ? fn : null;
			notify();
		},
		// Селектор для адреса или null, если запасных адресов нет (поведение как раньше).
		selectorFor(url) {
			const key = normalizeRelayUrl(url);
			if (!key || candidatesFor(key).length < 2) return null;
			let sel = selectors.get(key);
			if (!sel) {
				sel = createSelector(key, typeof url === "string" ? url.trim() : key);
				selectors.set(key, sel);
			}
			return sel;
		},
		selectors: () => [...selectors.values()].filter((s) => s.isActive()),
		subscribe(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		resetMemory() {
			mem = { v: 1, relays: {} };
			persist();
			for (const s of selectors.values()) s.resetMemory?.();
			notify();
		},
		// Одна проверка основного адреса у тех relay, что сейчас на запасном.
		async reprobeOnce(probe) {
			if (reprobe.running) return;
			reprobe.running = true;
			reprobe.lastRunAt = now();
			try {
				for (const sel of api.selectors()) {
					if (!sel.onBackup()) continue;
					let ok = false;
					try {
						const res = await probe(sel.primary());
						ok = Boolean(res?.ok);
					} catch {
						ok = false;
					}
					sel.noteProbe(ok);
				}
			} finally {
				reprobe.running = false;
			}
		},
		// Таймер раз в 5 минут (+ возврат в приложение/сеть, не чаще того же интервала).
		// Пока запасных адресов нет в работе — холостой тик без сети.
		ensureReprobe(probe, { intervalMs = REPROBE_INTERVAL_MS } = {}) {
			reprobe.probe = probe;
			if (reprobe.timer) return () => api.stopReprobe();
			const tick = () => {
				if (reprobe.probe) api.reprobeOnce(reprobe.probe);
			};
			reprobe.timer = setInterval(tick, intervalMs);
			if (typeof reprobe.timer?.unref === "function") reprobe.timer.unref();
			const onWake = () => {
				if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
				if (now() - reprobe.lastRunAt >= intervalMs) tick();
			};
			try {
				globalThis.addEventListener?.("online", onWake);
				globalThis.document?.addEventListener?.("visibilitychange", onWake);
				reprobe.cleanup = () => {
					globalThis.removeEventListener?.("online", onWake);
					globalThis.document?.removeEventListener?.("visibilitychange", onWake);
				};
			} catch {
				reprobe.cleanup = null;
			}
			return () => api.stopReprobe();
		},
		stopReprobe() {
			if (reprobe.timer) clearInterval(reprobe.timer);
			reprobe.timer = null;
			reprobe.probe = null;
			reprobe.cleanup?.();
			reprobe.cleanup = null;
		},
	};
	return api;
}

export const endpointRegistry = createEndpointRegistry();
export const setCandidateSource = (fn) => endpointRegistry.setSource(fn);
export const getEndpointSelector = (url) => endpointRegistry.selectorFor(url);

// Адрес, по которому реально ходит транспорт к этому relay: рабочий запасной, если сидим на нём,
// иначе канонический. Для проб и замеров (иначе при заблокированном основном они красные).
export function transportUrlFor(url) {
	try {
		const sel = endpointRegistry.selectorFor(url);
		if (!sel) return url;
		return sel.snapshot().candidates.find((c) => c.current)?.url ?? url;
	} catch {
		return url;
	}
}

// Сколько ждать «connected» у вызывающего: базовый срок + один таймаут рукопожатия, если у relay
// есть запасные адреса (первый может молчать до 6 с, и ждать ответа от второго всё равно нужно).
export function connectWaitMs(urls, baseMs = 8000) {
	const list = Array.isArray(urls) ? urls : [urls];
	const has = list.some((u) => typeof u === "string" && u && endpointRegistry.selectorFor(u));
	return has ? baseMs + DEFAULT_CONNECT_TIMEOUT_MS : baseMs;
}
