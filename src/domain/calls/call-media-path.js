// Фактический путь последнего соединённого звонка в этой вкладке.
// Карточка «Свой сервер» читает его вместо текста «до соединения».
// Адрес кандидата сюда не кладётся: человеку нужен тип пути, не IP.

const TYPES = new Set(["host", "srflx", "prflx", "relay"]);

let last = null;
let lastPeer = "";
let activePc = null;
const listeners = new Set();
const peerListeners = new Set();

function notify() {
	for (const fn of listeners) {
		try {
			fn(last);
		} catch {
			// сбой экрана не должен ронять запись пути
		}
	}
}

function notifyPeer() {
	for (const fn of peerListeners) {
		try {
			fn(lastPeer);
		} catch {
			// сбой экрана не должен ронять отметку собеседника
		}
	}
}

// turn:host:3478 и turns:[2001:db8::1]:5349 — не http URL. new URL() без //
// не достаёт hostname, а в статистике ICE слэшей обычно нет.
export function hostFromIceUrl(raw) {
	if (typeof raw !== "string") return "";
	let text = raw.trim();
	if (!text) return "";
	text = text.replace(/^(?:turns?|stuns?):/i, "");
	if (text.startsWith("//")) text = text.slice(2);
	const query = text.indexOf("?");
	if (query !== -1) text = text.slice(0, query);
	if (text.startsWith("[")) {
		const end = text.indexOf("]");
		return end > 1 ? text.slice(1, end).toLowerCase() : "";
	}
	const host = text.split("/")[0].split(":")[0];
	return host.toLowerCase();
}

function normalizeType(value) {
	const type = typeof value === "string" ? value.toLowerCase() : "";
	return TYPES.has(type) ? type : "";
}

function formatLeg(type, protocol) {
	const leg = type || "?";
	const proto = typeof protocol === "string" ? protocol.toLowerCase() : "";
	return proto ? `${leg}/${proto}` : leg;
}

// Мобильный WebView иногда отдаёт статистику массивом, без Map.get.
function asReport(report) {
	if (!report) return null;
	if (typeof report.get === "function" && typeof report.forEach === "function") return report;
	if (typeof report.forEach === "function") {
		const map = new Map();
		report.forEach((stat, id) => {
			const key = stat?.id || id;
			if (key) map.set(key, stat);
		});
		return map;
	}
	const list = Array.isArray(report) ? report : null;
	if (!list) return null;
	const map = new Map();
	for (const stat of list) {
		if (stat?.id) map.set(stat.id, stat);
	}
	return map;
}

function eachStat(report, fn) {
	const map = asReport(report);
	if (!map) return;
	map.forEach((stat) => fn(stat));
}

function getStat(report, id) {
	if (!id) return null;
	const map = asReport(report);
	if (!map || typeof map.get !== "function") return null;
	return map.get(id) ?? null;
}

// null — пары ещё нет, вызывающий может повторить чтение.
// kind: relay | stun | direct. relayHost — хост TURN из url кандидата, без порта.
export function mediaPathFromStats(report) {
	if (!report) return null;
	let transport = null;
	let selected = null;
	let nominated = null;
	eachStat(report, (stat) => {
		if (!stat || typeof stat !== "object") return;
		if (stat.type === "transport") transport = stat;
		if (stat.type !== "candidate-pair") return;
		if (stat.selected === true) selected = stat;
		if (stat.nominated) nominated = stat;
	});
	const pairId = transport?.selectedCandidatePairId;
	const pair = (pairId && getStat(report, pairId)) || selected || nominated;
	if (!pair) return null;
	const local = getStat(report, pair.localCandidateId);
	const remote = getStat(report, pair.remoteCandidateId);
	const localType = normalizeType(local?.candidateType);
	const remoteType = normalizeType(remote?.candidateType);
	if (!localType && !remoteType) return null;
	const viaRelay = localType === "relay" || remoteType === "relay";
	const viaStun = localType === "srflx" || remoteType === "srflx";
	const kind = viaRelay ? "relay" : viaStun ? "stun" : "direct";
	const relayUrl = localType === "relay" ? local?.url : remoteType === "relay" ? remote?.url : "";
	return {
		kind,
		label: `${formatLeg(localType, local?.protocol)} → ${formatLeg(remoteType, remote?.protocol)}`,
		relayHost: hostFromIceUrl(typeof relayUrl === "string" ? relayUrl : ""),
	};
}

// seq — номер чтения. Более позднее чтение не затирается старым.
// unread не затирает уже прочитанный путь: на телефоне getStats часто
// зависает и таймаут приходит уже после удачного чтения.
export function recordConnectedMediaPath(path) {
	if (!path || typeof path.kind !== "string") return last;
	if (last && typeof path.seq === "number" && typeof last.seq === "number" && path.seq < last.seq) return last;
	if (path.kind === "unread" && last && last.kind !== "unread") return last;
	last = path;
	notify();
	return last;
}

export function getConnectedMediaPath() {
	return last;
}

export function onConnectedMediaPath(fn) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

export function resetConnectedMediaPath() {
	last = null;
	lastPeer = "";
	activePc = null;
	notify();
	notifyPeer();
}

// Собеседник соединённого звонка в этой вкладке. Звонок доказывает сессию
// на реле, даже если эфемерное присутствие до телефона не дошло.
export function noteConnectedCallPeer(pubkey) {
	const next = typeof pubkey === "string" ? pubkey.trim().toLowerCase() : "";
	if (!next || next === lastPeer) return lastPeer;
	lastPeer = next;
	notifyPeer();
	return lastPeer;
}

export function getConnectedCallPeer() {
	return lastPeer;
}

export function onConnectedCallPeer(fn) {
	peerListeners.add(fn);
	return () => peerListeners.delete(fn);
}

// Живой RTCPeerConnection, пока звонок не закрыт. Кнопка «Обновить статус»
// читает его статистику, если событие ICE путь так и не записало.
export function setActiveCallPeerConnection(pc) {
	activePc = pc || null;
}

export function getActiveCallPeerConnection() {
	return activePc;
}

// ownHosts — хосты своего TURN (хост сопряжения и URI кредов). Пустой relayHost
// не выдаёт «свой» и не выдаёт «чужой»: это просто TURN.
export function connectedMediaPathView(path, ownHosts) {
	if (!path) return { key: "profile.selfHosted.turnMediaNote" };
	if (path.kind === "unread") return { key: "profile.selfHosted.turnMediaUnread" };
	const vars = path.label ? { path: path.label } : undefined;
	if (path.kind === "relay") {
		const hosts = (ownHosts || []).map((host) => String(host).trim().toLowerCase()).filter(Boolean);
		if (path.relayHost && hosts.length) {
			const own = hosts.some((host) => host === path.relayHost.toLowerCase());
			return { key: own ? "profile.selfHosted.turnMediaRelayOwn" : "profile.selfHosted.turnMediaRelayOther", vars };
		}
		return { key: "profile.selfHosted.turnMediaRelay", vars };
	}
	if (path.kind === "stun") return { key: "profile.selfHosted.turnMediaStun", vars };
	if (path.kind === "direct") return { key: "profile.selfHosted.turnMediaDirect", vars };
	return { key: "profile.selfHosted.turnMediaNote" };
}
