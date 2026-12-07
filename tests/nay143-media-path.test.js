// NAY-143. После connected-звонка карточка «Свой сервер» берёт выбранную пару
// кандидатов, а не текст «до соединения».
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createMediaController } from "../src/domain/calls/media-controller.js";
import {
	mediaPathFromStats,
	recordConnectedMediaPath,
	getConnectedMediaPath,
	resetConnectedMediaPath,
	connectedMediaPathView,
} from "../src/domain/calls/call-media-path.js";

function reportOf({ pair, local, remote, transport }) {
	const map = new Map();
	if (local) map.set(local.id, local);
	if (remote) map.set(remote.id, remote);
	if (pair) map.set(pair.id, pair);
	if (transport) map.set(transport.id, transport);
	return map;
}

function relayReport(url = "turn:turn.isle.example:3478?transport=udp") {
	return reportOf({
		transport: { id: "T", type: "transport", selectedCandidatePairId: "P" },
		local: { id: "L", type: "local-candidate", candidateType: "relay", protocol: "udp", url, address: "203.0.113.8" },
		remote: { id: "R", type: "remote-candidate", candidateType: "host", protocol: "udp", address: "198.51.100.4" },
		pair: { id: "P", type: "candidate-pair", nominated: true, state: "succeeded", localCandidateId: "L", remoteCandidateId: "R" },
	});
}

beforeEach(() => {
	resetConnectedMediaPath();
});

test("stats: relay, stun и direct без адресов", () => {
	const relay = mediaPathFromStats(relayReport());
	assert.equal(relay.kind, "relay");
	assert.equal(relay.label, "relay/udp → host/udp");
	assert.equal(relay.relayHost, "turn.isle.example");
	assert.equal(mediaPathFromStats(relayReport("turns:[2001:db8::1]:5349")).relayHost, "2001:db8::1");
	assert.equal(JSON.stringify(relay).includes("203.0.113.8"), false);

	const stun = mediaPathFromStats(reportOf({
		local: { id: "L", type: "local-candidate", candidateType: "srflx", protocol: "udp" },
		remote: { id: "R", type: "remote-candidate", candidateType: "host", protocol: "udp" },
		pair: { id: "P", type: "candidate-pair", nominated: true, localCandidateId: "L", remoteCandidateId: "R" },
	}));
	assert.equal(stun.kind, "stun");

	const direct = mediaPathFromStats(reportOf({
		local: { id: "L", type: "local-candidate", candidateType: "host", protocol: "udp" },
		remote: { id: "R", type: "remote-candidate", candidateType: "prflx", protocol: "udp" },
		pair: { id: "P", type: "candidate-pair", selected: true, localCandidateId: "L", remoteCandidateId: "R" },
	}));
	assert.equal(direct.kind, "direct");
	assert.equal(mediaPathFromStats(new Map()), null);
});

test("подпись: свой TURN, чужой TURN, напрямую, до звонка", () => {
	const relay = mediaPathFromStats(relayReport());
	assert.equal(connectedMediaPathView(null).key, "profile.selfHosted.turnMediaNote");
	assert.equal(
		connectedMediaPathView(relay, ["turn.isle.example"]).key,
		"profile.selfHosted.turnMediaRelayOwn",
	);
	assert.equal(
		connectedMediaPathView(relay, ["other.example"]).key,
		"profile.selfHosted.turnMediaRelayOther",
	);
	assert.equal(connectedMediaPathView(relay, []).key, "profile.selfHosted.turnMediaRelay");
	assert.equal(
		connectedMediaPathView({ kind: "direct", label: "host/udp → host/udp" }).key,
		"profile.selfHosted.turnMediaDirect",
	);
	assert.equal(connectedMediaPathView({ kind: "unread" }).key, "profile.selfHosted.turnMediaUnread");
});

test("старое чтение и unread не затирают уже известный путь", () => {
	recordConnectedMediaPath({ kind: "direct", label: "host → host", seq: 2 });
	recordConnectedMediaPath({ kind: "relay", label: "relay → host", seq: 1 });
	assert.equal(getConnectedMediaPath().kind, "direct");
	recordConnectedMediaPath({ kind: "unread", seq: 2 });
	assert.equal(getConnectedMediaPath().kind, "direct");
	recordConnectedMediaPath({ kind: "unread", seq: 9 });
	assert.equal(getConnectedMediaPath().kind, "direct");
	recordConnectedMediaPath({ kind: "relay", label: "relay/udp → host/udp", relayHost: "turn.isle.example", seq: 3 });
	assert.equal(getConnectedMediaPath().kind, "relay");
});

class FakePc {
	constructor() {
		this.iceConnectionState = "new";
		this.closed = false;
		FakePc.instances.push(this);
	}
	addTrack() {}
	async createOffer() {
		return { type: "offer", sdp: "offer" };
	}
	async setLocalDescription(desc) {
		this.localDescription = desc;
	}
	close() {
		this.closed = true;
		this.connectionState = "closed";
	}
}
FakePc.instances = [];

function controller(extra = {}) {
	FakePc.instances = [];
	const events = [];
	const created = createMediaController({
		RTCPeerConnectionImpl: FakePc,
		getUserMediaImpl: async () => ({ getTracks: () => [{ stop() {} }] }),
		iceServers: [{ urls: "stun:example" }],
		onEvent: (event) => events.push(event),
		onLocalStream: () => {},
		onRemoteStream: () => {},
		mediaPathRetryMs: 0,
		...extra,
	});
	return { created, events };
}

test("ICE connected без getStats не пишет путь и не опрашивает статистику", async () => {
	const original = globalThis.setInterval;
	let polls = 0;
	globalThis.setInterval = (...args) => {
		polls += 1;
		return original(...args);
	};
	try {
		const { created, events } = controller();
		await created.execute({ type: "ACQUIRE_MIC" });
		const pc = FakePc.instances[0];
		pc.iceConnectionState = "connected";
		pc.oniceconnectionstatechange();
		assert.deepEqual(events, [{ type: "ICE_CONNECTED" }]);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(getConnectedMediaPath(), null);
		assert.equal(polls, 0);
	} finally {
		globalThis.setInterval = original;
	}
});

test("ICE connected пишет путь, и запись переживает close", async () => {
	const { created, events } = controller();
	await created.execute({ type: "ACQUIRE_MIC" });
	const pc = FakePc.instances[0];
	let resolveStats;
	pc.getStats = () => new Promise((resolve) => {
		resolveStats = resolve;
	});
	pc.iceConnectionState = "completed";
	pc.oniceconnectionstatechange();
	assert.deepEqual(events, [{ type: "ICE_CONNECTED" }]);
	await created.execute({ type: "CLOSE_PC" });
	resolveStats(relayReport());
	await new Promise((resolve) => setTimeout(resolve, 20));
	const path = getConnectedMediaPath();
	assert.equal(path.kind, "relay");
	assert.equal(path.relayHost, "turn.isle.example");
	assert.equal(path.label, "relay/udp → host/udp");
});

test("пустая статистика повторяется, потом путь; если так и пусто — unread", async () => {
	const { created } = controller();
	await created.execute({ type: "ACQUIRE_MIC" });
	const pc = FakePc.instances[0];
	let calls = 0;
	pc.getStats = async () => {
		calls += 1;
		if (calls === 1) return new Map();
		return relayReport();
	};
	pc.iceConnectionState = "connected";
	pc.oniceconnectionstatechange();
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(calls >= 2, true);
	assert.equal(getConnectedMediaPath().kind, "relay");

	resetConnectedMediaPath();
	const again = controller();
	await again.created.execute({ type: "ACQUIRE_MIC" });
	const pc2 = FakePc.instances[0];
	pc2.getStats = async () => new Map();
	pc2.iceConnectionState = "connected";
	pc2.oniceconnectionstatechange();
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(getConnectedMediaPath().kind, "unread");
});

test("connectionState connected пишет путь без события ICE", async () => {
	const { created, events } = controller();
	await created.execute({ type: "ACQUIRE_MIC" });
	const pc = FakePc.instances[0];
	pc.getStats = async () => relayReport();
	pc.connectionState = "connected";
	pc.iceConnectionState = "checking";
	pc.onconnectionstatechange();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(events.some((event) => event.type === "ICE_CONNECTED"), false);
	assert.equal(getConnectedMediaPath().kind, "relay");
	assert.equal(getConnectedMediaPath().label, "relay/udp → host/udp");
});

test("зависший getStats сменяется на unread, поздний ответ всё же пишет путь", async () => {
	const { created } = controller({ mediaPathStatsTimeoutMs: 15, mediaPathRetryMs: 0 });
	await created.execute({ type: "ACQUIRE_MIC" });
	const pc = FakePc.instances[0];
	let resolveStats;
	pc.getStats = () => new Promise((resolve) => {
		resolveStats = resolve;
	});
	pc.iceConnectionState = "connected";
	pc.oniceconnectionstatechange();
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(getConnectedMediaPath().kind, "unread");
	resolveStats(relayReport());
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(getConnectedMediaPath().kind, "relay");
});

test("статистика массивом, без Map, тоже читается", () => {
	const report = relayReport();
	const list = [...report.values()];
	assert.equal(mediaPathFromStats(list).kind, "relay");
});
