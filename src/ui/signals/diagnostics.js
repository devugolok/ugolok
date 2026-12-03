import { useState, useEffect, useRef } from "preact/hooks";
import { measureRelay } from "./relay-measure.js";
import { requestServiceRecheck } from "./service-health-core.js";
import { getRelayMembers, connState } from "./transport.js";
import { endpointRegistry } from "../../core/transport/endpoint-candidates.js";
import { probeRelay } from "../../core/transport/endpoint-health.js";
import { t } from "./i18n.js";
import { getRuntimeConfigMeta, onRuntimeConfigMeta, refreshRuntimeConfig } from "../../domain/settings/runtime-config.js";
import { getBootLog, countProblems, subscribeBootLog } from "../../core/diag/boot-log.js";

// Задержка реле — signals/relay-measure.js (та же проба, что у общего владельца проверок сервисов).
export { RELAY_MEASURE_TIMEOUT_MS } from "./relay-measure.js";

// Замеры делаются ТОЛЬКО по явной команде и при открытии экрана — не по
// таймеру. Автообновление раз в N секунд открывало бы по одноразовому
// сокету на каждое реле каждые N секунд всё время, пока экран открыт;
// на экране, куда заходят "посмотреть, всё ли нормально", это чистый
// вред и лишний трафик.
//
// Состояние реле (список и "на связи ли") — другое дело: оно читается из пула в памяти, без
// сети. Раньше список снимался один раз при открытии, и если экран открыли в момент
// пересоздания пула (вход, смена реле), он так и показывал «Реле не настроены» / «0 из 0»,
// хотя связь давно была. Теперь список перечитывается при каждой смене connState и раз в
// MEMBERS_REFRESH_MS, а замер задержки запускается сам, когда появляются ещё не замеренные реле.
export const MEMBERS_REFRESH_MS = 2000;

// "На связи": сокет открыт и (если реле просило AUTH) вход пройден. authenticating — ещё нет.
const UP_STATES = new Set(["connected", "subscribed"]);
export function isRelayUp(state) {
	return UP_STATES.has(state);
}

export function sameMembers(a, b) {
	return a.length === b.length && a.every((m, i) => m.url === b[i].url && m.state === b[i].state && m.read === b[i].read && m.write === b[i].write);
}

export function useRelayStatus() {
	const [members, setMembers] = useState(() => getRelayMembers());
	const [latency, setLatency] = useState({});
	// Сколько замеров идёт сейчас: «Замеряю…» гаснет, когда закончились ВСЕ (раньше первый
	// закончившийся гасил кнопку, пока второй ещё шёл).
	const [inFlight, setInFlight] = useState(0);
	const alive = useRef(true);
	const probed = useRef(new Set());

	async function probe(list) {
		if (list.length === 0) return;
		for (const m of list) probed.current.add(m.url);
		// latency[url] === undefined — замер идёт / ещё не было: строка «Замеряю…», а не «нет ответа»
		setLatency((prev) => {
			const next = { ...prev };
			for (const m of list) delete next[m.url];
			return next;
		});
		setInFlight((n) => n + 1);
		try {
			const results = await Promise.all(list.map((m) => measureRelay(m.url)));
			if (!alive.current) return;
			setLatency((prev) => ({ ...prev, ...Object.fromEntries(results.map((r) => [r.url, r.latencyMs])) }));
		} finally {
			if (alive.current) setInFlight((n) => Math.max(0, n - 1));
		}
	}

	function readMembers() {
		const list = getRelayMembers();
		setMembers((prev) => (sameMembers(prev, list) ? prev : list));
		return list;
	}

	// «Замерить снова»: свои строки реле и внеочередная проба общего владельца (боковая панель).
	async function refresh() {
		requestServiceRecheck();
		await probe(readMembers());
	}

	useEffect(() => {
		alive.current = true;
		// Открытие экрана — единственный (кроме «Замерить снова») момент, когда relay замеряется и для
		// боковой панели: фоновых проб relay нет (service-health.js).
		requestServiceRecheck(["relay"]);
		const onChange = () => {
			const list = readMembers();
			const fresh = list.filter((m) => !probed.current.has(m.url));
			if (fresh.length) probe(fresh);
		};
		onChange();
		const unsubscribe = connState.subscribe(onChange);
		const timer = setInterval(onChange, MEMBERS_REFRESH_MS);
		return () => {
			alive.current = false;
			unsubscribe();
			clearInterval(timer);
		};
	}, []);

	return { members, latency, probing: inFlight > 0, refresh };
}

// Место на устройстве — единственный объём, который известен честно и
// без единой строчки серверного кода. estimate() отдаёт суммарно по
// IndexedDB и Cache Storage; ни в каком браузере он не точен до байта
// (спецификация прямо разрешает округление ради приватности), поэтому
// показываем как есть и не пытаемся сверять с суммой по таблицам.
export function useDeviceStorage() {
	const [state, setState] = useState({ supported: true, usage: null, quota: null });

	useEffect(() => {
		if (!navigator.storage?.estimate) {
			setState({ supported: false, usage: null, quota: null });
			return;
		}
		let cancelled = false;
		navigator.storage
			.estimate()
			.then((e) => !cancelled && setState({ supported: true, usage: e.usage ?? null, quota: e.quota ?? null }))
			.catch(() => !cancelled && setState({ supported: true, usage: null, quota: null }));
		return () => {
			cancelled = true;
		};
	}, []);

	return state;
}

export function useBootLog() {
	const [, force] = useState(0);
	useEffect(() => subscribeBootLog(() => force((n) => n + 1)), []);
	return { lines: getBootLog(), problems: countProblems() };
}

// Байты -> человекочитаемо. Отдельная функция, а не formatFileSize из
// domain/files: тот форматирует размер ФАЙЛА (нужна точность до
// килобайта), здесь речь о единицах гигабайт, и лишние знаки только
// мешают читать.
export function formatBytes(bytes) {
	if (bytes == null) return null;
	// Единицы — из словаря: «МБ» в английском интерфейсе было ошибкой перевода.
	const units = ["b", "kb", "mb", "gb"].map((u) => t(`diagnostics.units.${u}`));
	let value = bytes;
	let i = 0;
	while (value >= 1024 && i < units.length - 1) {
		value /= 1024;
		i += 1;
	}
	return `${value.toFixed(value >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

// Запасные адреса relay (config.json → relayCandidates): живое состояние для «Диагностики» и
// тихой пометки в боковой панели. Без списков кандидатов routes пуст, и экран ничего не рисует.
// poll=false — только подписка на реестр (боковая панель: опроса раз в 2 с ей не нужно).
export function useEndpointRoutes({ poll = true } = {}) {
	const read = () => endpointRegistry.selectors().map((s) => ({ ...s.snapshot(), onBackup: s.onBackup() }));
	const [routes, setRoutes] = useState(read);
	const [checking, setChecking] = useState(false);
	const [results, setResults] = useState({});
	const alive = useRef(true);

	useEffect(() => {
		alive.current = true;
		const sync = () => {
			if (alive.current) setRoutes(read());
		};
		sync();
		const unsubscribe = endpointRegistry.subscribe(sync);
		const timer = poll ? setInterval(sync, MEMBERS_REFRESH_MS) : null;
		return () => {
			alive.current = false;
			unsubscribe();
			if (timer) clearInterval(timer);
		};
	}, []);

	// «Проверить все адреса»: короткая проба каждого кандидата, результат — только на экране
	// (память о здоровье адресов не трогаем: это решает сам транспорт по реальным попыткам).
	async function checkAll() {
		const urls = routes.flatMap((r) => r.candidates.map((c) => c.url));
		if (urls.length === 0) return;
		setChecking(true);
		setResults({});
		try {
			const out = await Promise.all(urls.map(async (url) => [url, (await probeRelay(url, { timeoutMs: 4000 }).catch(() => null))?.ok ? "ok" : "fail"]));
			if (alive.current) setResults(Object.fromEntries(out));
		} finally {
			if (alive.current) setChecking(false);
		}
	}

	function forget() {
		endpointRegistry.resetMemory();
		setResults({});
	}

	return { routes, checking, results, checkAll, forget, onBackup: routes.some((r) => r.onBackup) };
}

// Откуда взят config (подписанный слой): живая сводка для блока «Конфигурация» и кнопка «Обновить».
export function useConfigMeta() {
	const [meta, setMeta] = useState(getRuntimeConfigMeta);
	const [refreshing, setRefreshing] = useState(false);
	const alive = useRef(true);

	useEffect(() => {
		alive.current = true;
		setMeta(getRuntimeConfigMeta());
		const off = onRuntimeConfigMeta((m) => {
			if (alive.current) setMeta(m);
		});
		return () => {
			alive.current = false;
			off();
		};
	}, []);

	async function refresh() {
		setRefreshing(true);
		try {
			await refreshRuntimeConfig();
		} catch {
			// ошибка уже отражена в meta.attempts
		} finally {
			if (alive.current) {
				setMeta(getRuntimeConfigMeta());
				setRefreshing(false);
			}
		}
	}

	return { meta, refreshing, refresh };
}
