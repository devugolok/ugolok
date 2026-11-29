// Минимальное реле в памяти для тестов документа решений: publish() кладёт
// событие (replaceable/addressable — только самое свежее), connection() отдаёт
// то, что нужно createSubscriber/oneShotRequest: REQ -> EVENT… -> EOSE.
// offline=true — реле молчит (oneShotRequest упрётся в таймаут), publish падает.

function dTag(event) {
	return event.tags?.find((t) => t[0] === "d")?.[1] ?? "";
}

function replaceKey(event) {
	const k = event.kind;
	if (k === 0 || k === 3 || (k >= 10000 && k < 20000)) return `${k}:${event.pubkey}`;
	if (k >= 30000 && k < 40000) return `${k}:${event.pubkey}:${dTag(event)}`;
	return null;
}

function matches(filter, event) {
	if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
	if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
	if (filter["#d"] && !filter["#d"].includes(dTag(event))) return false;
	return true;
}

export function createFakeRelay() {
	const events = [];
	const relay = {
		events,
		offline: false,
		async publish(event) {
			if (relay.offline) throw new Error("fake relay offline");
			const key = replaceKey(event);
			if (key) {
				const idx = events.findIndex((e) => replaceKey(e) === key);
				if (idx !== -1) {
					const old = events[idx];
					if (old.created_at > event.created_at || (old.created_at === event.created_at && old.id <= event.id)) return { ok: true };
					events.splice(idx, 1);
				}
			}
			events.push(event);
			return { ok: true };
		},
		connection() {
			const handlers = [];
			return {
				addMessageHandler(h) {
					handlers.push(h);
				},
				removeMessageHandler(h) {
					const i = handlers.indexOf(h);
					if (i !== -1) handlers.splice(i, 1);
				},
				send(msg) {
					if (relay.offline || msg[0] !== "REQ") return;
					const [, subId, ...filters] = msg;
					const found = events.filter((e) => filters.some((f) => matches(f, e)));
					setTimeout(() => {
						for (const e of found) for (const h of [...handlers]) if (h(["EVENT", subId, e])) break;
						for (const h of [...handlers]) if (h(["EOSE", subId])) break;
					}, 0);
				},
			};
		},
	};
	return relay;
}

export const acceptAll = async (batch) => batch.map(() => true);
