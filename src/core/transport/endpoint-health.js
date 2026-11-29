// Одна попытка без ретрая на нестабильной сети (Wi-Fi роуминг, спутник,
// перегруженный relay/coturn под нагрузкой) — это монетка, не проверка: та
// же сеть за 2.5с то укладывается, то нет от перезагрузки к перезагрузке.
// withRetry() даёт probe-функциям несколько попыток, прежде чем сдаться —
// см. connection-endpoints.jsx, где он оборачивает каждую из трёх проверок.
export async function withRetry(probe, { attempts = 3, delayMs = 700, isCancelled = () => false } = {}) {
	let result = { ok: false, ms: null };
	for (let i = 0; i < attempts; i++) {
		if (isCancelled()) return result;
		result = await probe();
		if (result.ok || isCancelled()) return result;
		if (i < attempts - 1) {
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
	}
	return result;
}

// Панель статуса (services-status-panel.jsx) пробует relay и TURN с тем же таймаутом,
// что Blossom: на узком канале новое соединение за 4–5 с не успевало, хотя сервис жил.
// Виджет входа (connection-endpoints.jsx, withRetry) оставлен на прежних значениях по умолчанию.
export const RELAY_PROBE_TIMEOUT_MS = 8000;
export const ICE_PROBE_TIMEOUT_MS = 8000;

export async function probeRelay(url, { timeoutMs = 4000 } = {}) {
	if (typeof globalThis.WebSocket !== "function") {
		return { ok: false, ms: null, error: "no WebSocket" };
	}
	const started = Date.now();
	let ws;
	try {
		ws = new globalThis.WebSocket(url);
	} catch (e) {
		return { ok: false, ms: null, error: String(e) };
	}
	return new Promise((resolve) => {
		let done = false;
		const finish = (ok) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				ws.close();
			} catch {
				// already closed
			}
			resolve({ ok, ms: ok ? Math.max(0, Date.now() - started) : null });
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		ws.onopen = () => finish(true);
		ws.onerror = () => finish(false);
	});
}

// Время до onopen — это новое рукопожатие (до острова около секунды даже когда
// реле отвечает быстро). Порог «медленно» на стартовом экране — про задержку
// уже открытого обмена, поэтому здесь меряется REQ → EOSE, не открытие сокета.
export async function probeRelayRoundTrip(url, { timeoutMs = 4000 } = {}) {
	if (typeof globalThis.WebSocket !== "function") {
		return { ok: false, ms: null, error: "no WebSocket" };
	}
	let ws;
	try {
		ws = new globalThis.WebSocket(url);
	} catch (e) {
		return { ok: false, ms: null, error: String(e) };
	}
	const reqId = `ugolok-health-${Math.random().toString(16).slice(2)}`;
	return new Promise((resolve) => {
		let done = false;
		let sentAt = 0;
		const finish = (ok, ms) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				ws.close();
			} catch {
				// already closed
			}
			resolve({ ok, ms: ok ? Math.max(0, ms) : null });
		};
		const timer = setTimeout(() => finish(false, null), timeoutMs);
		ws.onopen = () => {
			sentAt = Date.now();
			try {
				ws.send(JSON.stringify(["REQ", reqId, { ids: ["0".repeat(64)], limit: 1 }]));
			} catch {
				finish(false, null);
			}
		};
		ws.onmessage = (ev) => {
			let msg;
			try {
				msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
			} catch {
				return;
			}
			if (msg?.[0] === "EOSE" && msg[1] === reqId) finish(true, Date.now() - sentAt);
		};
		ws.onerror = () => finish(false, null);
	});
}

// Проба Blossom — GET /.well-known/health (есть в нашем Blossom, отвечает 200 без тела),
// а не корень: GET / давал 404 в журнале каждые 45 с от каждого клиента. Чужой Blossom
// без этого пути ответит 404 — это по-прежнему «сервер жив» (статус < 500).
// Таймаут 8 с: через VPN одно новое TLS-соединение до ответа — ~1.1 с, под нагрузкой больше.
export const BLOSSOM_PROBE_TIMEOUT_MS = 8000;

export function blossomHealthUrl(url) {
	if (typeof url !== "string" || !url) return url;
	try {
		const u = new URL(url);
		u.pathname = u.pathname.replace(/\/+$/, "") + "/.well-known/health";
		u.search = "";
		u.hash = "";
		return u.href;
	} catch {
		return url.replace(/\/+$/, "") + "/.well-known/health";
	}
}

export async function probeBlossom(url, { timeoutMs = BLOSSOM_PROBE_TIMEOUT_MS } = {}) {
	if (typeof globalThis.fetch !== "function") {
		return { ok: false, ms: null, error: "no fetch" };
	}
	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await globalThis.fetch(blossomHealthUrl(url), { method: "GET", cache: "no-store", signal: controller.signal });
		const ok = response.status >= 200 && response.status < 500;
		return { ok, ms: ok ? Math.max(0, Date.now() - started) : null };
	} catch {
		return { ok: false, ms: null };
	} finally {
		clearTimeout(timer);
	}
}

function hasTurnUrl(iceServers) {
	for (const server of iceServers || []) {
		const urls = Array.isArray(server?.urls) ? server.urls : server?.urls ? [server.urls] : [];
		if (urls.some((u) => typeof u === "string" && /^turns?:/i.test(u))) return true;
	}
	return false;
}

function isRelayCandidate(candidate) {
	if (candidate.type) return candidate.type === "relay";
	return /\btyp relay\b/.test(candidate.candidate || "");
}

export async function probeIce(iceServers, { timeoutMs = 5000 } = {}) {
	if (typeof globalThis.RTCPeerConnection !== "function") {
		return { ok: false, ms: null, error: "no RTCPeerConnection" };
	}
	// Без turn:/turns: (креды не получены — остался STUN-only) проверять
	// нечего: с политикой relay сбор кандидатов закончится пустым, и раньше
	// это засчитывалось как «TURN работает».
	if (!hasTurnUrl(iceServers)) {
		return { ok: false, ms: null, error: "no TURN servers" };
	}
	const started = Date.now();
	let pc;
	try {
		// iceTransportPolicy: "relay" — без него первый пришедший кандидат почти
		// всегда host (локальный интерфейс, не требует ни STUN, ни TURN) и
		// finish(true) сработает мгновенно ДО того, как TURN-сервер вообще
		// ответит — проверка называется "проба TURN", но по факту не проверяла
		// бы TURN вообще, только что RTCPeerConnection способен собирать
		// кандидаты. Живая проверка (прод, 2026-09-06): без relay первый
		// кандидат — typ host; с relay — именно typ relay от coturn.
		pc = new globalThis.RTCPeerConnection({ iceServers, iceTransportPolicy: "relay" });
	} catch (e) {
		return { ok: false, ms: null, error: String(e) };
	}
	return new Promise((resolve) => {
		let done = false;
		const finish = (ok) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				pc.close();
			} catch {
				// already closed
			}
			resolve({ ok, ms: ok ? Math.max(0, Date.now() - started) : null });
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		// Успех — только relay-кандидат, то есть настоящая аллокация на TURN.
		// Сбор, закончившийся без него (неверные креды, порт закрыт), — провал.
		pc.onicecandidate = (ev) => {
			if (ev && ev.candidate && isRelayCandidate(ev.candidate)) finish(true);
		};
		pc.onicegatheringstatechange = () => {
			if (pc.iceGatheringState === "complete") finish(false);
		};
		try {
			pc.createDataChannel("probe");
			pc.createOffer()
				.then((offer) => pc.setLocalDescription(offer))
				.catch(() => finish(false));
		} catch {
			finish(false);
		}
	});
}
