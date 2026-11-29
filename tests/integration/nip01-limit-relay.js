// Локальное реле для NAY-88. NIP-01: since/until включительно, limit — потолок
// начальной выдачи, от новых к старым. Replaceable (0, 3, 1xxxx, 3xxxx) хранит
// только победителя LWW. Лимит применяется только если он есть в фильтре:
// молчаливого потолка нет, иначе проверка пагинации была бы не про тот код.
import { WebSocketServer } from "ws";
import { verify } from "../../src/core/crypto/sign.js";
import { lwwWinner } from "../../src/core/sync/lww.js";

function dTag(event) {
	return event.tags?.find((tag) => tag[0] === "d")?.[1] ?? "";
}

function replaceKey(event) {
	const kind = event.kind;
	if (kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000)) return `${kind}:${event.pubkey}`;
	if (kind >= 30000 && kind < 40000) return `${kind}:${event.pubkey}:${dTag(event)}`;
	return null;
}

function matchOne(filter, event) {
	if (!filter || typeof filter !== "object") return false;
	if (Array.isArray(filter.ids) && !filter.ids.includes(event.id)) return false;
	if (Array.isArray(filter.authors) && !filter.authors.includes(event.pubkey)) return false;
	if (Array.isArray(filter.kinds) && !filter.kinds.includes(event.kind)) return false;
	if (typeof filter.since === "number" && event.created_at < filter.since) return false;
	if (typeof filter.until === "number" && event.created_at > filter.until) return false;
	for (const [key, values] of Object.entries(filter)) {
		if (!key.startsWith("#") || !Array.isArray(values)) continue;
		const name = key.slice(1);
		const have = (event.tags ?? []).filter((tag) => tag[0] === name).map((tag) => tag[1]);
		if (!values.some((value) => have.includes(value))) return false;
	}
	return true;
}

function byNewest(a, b) {
	if (a.created_at !== b.created_at) return b.created_at - a.created_at;
	if (a.id === b.id) return 0;
	return a.id < b.id ? 1 : -1;
}

export function startLimitRelay() {
	const events = [];
	const replaceIndex = new Map();
	const subs = new Map();
	const reqLog = [];
	const state = { holdEose: false, silent: false, rejectPublishes: false };

	function query(filters) {
		const byId = new Map();
		for (const filter of filters) {
			let found = events.filter((event) => matchOne(filter, event));
			found.sort(byNewest);
			if (typeof filter.limit === "number") found = found.slice(0, Math.max(0, filter.limit));
			for (const event of found) byId.set(event.id, event);
		}
		return [...byId.values()].sort(byNewest);
	}

	function send(socket, msg) {
		if (socket.readyState !== 1) return;
		socket.send(JSON.stringify(msg));
	}

	function accept(event) {
		if (!event?.id || !verify(event)) return { ok: false, reason: "invalid: bad signature" };
		const key = replaceKey(event);
		if (key) {
			const prev = replaceIndex.get(key);
			if (prev) {
				if (lwwWinner(prev, event).id !== event.id) return { ok: true, reason: "replaced: have newer" };
				const idx = events.indexOf(prev);
				if (idx !== -1) events.splice(idx, 1);
			}
			replaceIndex.set(key, event);
		} else if (events.some((item) => item.id === event.id)) {
			return { ok: true, reason: "duplicate" };
		}
		events.push(event);
		for (const sub of subs.values()) {
			if (sub.filters.some((filter) => matchOne(filter, event))) send(sub.socket, ["EVENT", sub.subId, event]);
		}
		return { ok: true, reason: "" };
	}

	function releaseEose() {
		state.holdEose = false;
		for (const sub of subs.values()) {
			if (!sub.eoseSent) {
				send(sub.socket, ["EOSE", sub.subId]);
				sub.eoseSent = true;
			}
		}
	}

	const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	wss.on("connection", (socket) => {
		socket.on("message", (raw) => {
			let msg;
			try {
				msg = JSON.parse(raw.toString());
			} catch {
				return;
			}
			if (!Array.isArray(msg)) return;
			if (msg[0] === "EVENT") {
				if (state.silent) return;
				if (state.rejectPublishes) {
					send(socket, ["OK", msg[1]?.id, false, "blocked: test reject"]);
					return;
				}
				const result = accept(msg[1]);
				send(socket, ["OK", msg[1]?.id, result.ok, result.reason]);
				return;
			}
			if (msg[0] === "CLOSE") {
				subs.delete(`${socket}:${msg[1]}`);
				return;
			}
			if (msg[0] !== "REQ") return;
			const subId = msg[1];
			const filters = msg.slice(2);
			const found = query(filters);
			reqLog.push({ filters, ids: found.map((event) => event.id) });
			const sub = { socket, subId, filters, eoseSent: false };
			subs.set(`${socket}:${subId}`, sub);
			for (const event of found) send(socket, ["EVENT", subId, event]);
			if (!state.holdEose) {
				send(socket, ["EOSE", subId]);
				sub.eoseSent = true;
			}
		});
		socket.on("close", () => {
			for (const [key, sub] of subs) if (sub.socket === socket) subs.delete(key);
		});
	});

	return new Promise((resolve, reject) => {
		wss.once("error", reject);
		wss.once("listening", () => {
			const port = wss.address().port;
			resolve({
				url: `ws://127.0.0.1:${port}`,
				port,
				state,
				reqLog,
				query,
				insert(event) {
					return accept(event);
				},
				releaseEose,
				dropSockets() {
					for (const socket of wss.clients) socket.close();
				},
				counts() {
					const counts = {};
					for (const event of events) counts[event.kind] = (counts[event.kind] ?? 0) + 1;
					return counts;
				},
				reset() {
					events.length = 0;
					replaceIndex.clear();
					reqLog.length = 0;
					state.holdEose = false;
					state.silent = false;
					state.rejectPublishes = false;
				},
				close() {
					return new Promise((done) => wss.close(() => done()));
				},
			});
		});
	});
}
