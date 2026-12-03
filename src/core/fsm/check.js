// Статическая проверка таблицы автомата (fsm.js) — для тестов. Возвращает список проблем
// (пустой — всё в порядке):
//  - начальное состояние и все цели переходов существуют;
//  - каждое состояние достижимо из начального (guard не учитываются — любой переход возможен);
//  - нет тупиков: из каждого состояния, кроме объявленных final, есть выход в другое состояние;
//  - каждое событие, упомянутое где-либо в таблице, в КАЖДОМ состоянии либо обработано (on),
//    либо явно проигнорировано (ignore), либо явно запрещено (forbid).
function targetsOf(raw, self) {
	const list = Array.isArray(raw) ? raw : [raw];
	return list.map((c) => (typeof c === "string" ? c : (c.target ?? self)));
}

export function allEvents(def) {
	const events = new Set(def.events ?? []);
	const add = (o) => Object.keys(o ?? {}).forEach((e) => events.add(e));
	add(def.on);
	(def.ignore ?? []).forEach((e) => events.add(e));
	(def.forbid ?? []).forEach((e) => events.add(e));
	for (const s of Object.values(def.states)) {
		add(s.on);
		(s.ignore ?? []).forEach((e) => events.add(e));
		(s.forbid ?? []).forEach((e) => events.add(e));
	}
	return [...events].sort();
}

export function checkMachine(def) {
	const problems = [];
	const names = Object.keys(def.states);
	const final = new Set(def.final ?? []);
	if (!def.states[def.initial]) problems.push(`начальное состояние "${def.initial}" не описано`);
	for (const f of final) if (!def.states[f]) problems.push(`final "${f}" не описано`);

	const edges = new Map(names.map((n) => [n, new Set()]));
	for (const n of names) {
		const st = def.states[n];
		const off = new Set([...(st.ignore ?? []), ...(st.forbid ?? [])]);
		const shared = Object.fromEntries(Object.entries(def.on ?? {}).filter(([e]) => !off.has(e)));
		const on = { ...shared, ...(st.on ?? {}) };
		for (const [event, raw] of Object.entries(on)) {
			for (const target of targetsOf(raw, n)) {
				if (!def.states[target]) problems.push(`${n} --${event}--> "${target}": такого состояния нет`);
				else edges.get(n).add(target);
			}
		}
	}

	if (def.states[def.initial]) {
		const seen = new Set([def.initial]);
		const stack = [def.initial];
		while (stack.length) for (const t of edges.get(stack.pop())) if (!seen.has(t)) seen.add(t), stack.push(t);
		for (const n of names) if (!seen.has(n)) problems.push(`состояние "${n}" недостижимо из "${def.initial}"`);
	}

	for (const n of names) {
		if (final.has(n)) continue;
		if (![...edges.get(n)].some((t) => t !== n)) problems.push(`тупик: из "${n}" нет выхода (не объявлено final)`);
	}

	const events = allEvents(def);
	for (const n of names) {
		const s = def.states[n];
		const known = new Set([...Object.keys(def.on ?? {}), ...Object.keys(s.on ?? {}), ...(s.ignore ?? []), ...(s.forbid ?? []), ...(def.ignore ?? []), ...(def.forbid ?? [])]);
		for (const e of events) if (!known.has(e)) problems.push(`"${n}": событие ${e} не обработано и не помечено ignore/forbid`);
		for (const e of s.ignore ?? []) if (s.on?.[e] !== undefined) problems.push(`"${n}": событие ${e} и обработано, и в ignore`);
	}
	return problems;
}
