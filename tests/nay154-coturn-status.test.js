// NAY-154. Карточка «Свой TURN» не пишет «неизвестно», если служба видна
// в статусе, креды уже выданы или голос уже шёл через этот TURN.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findCoturnService, turnServiceView } from "../src/domain/settings/selfhost-turn-status.js";

const CREDS_OK = { active: true, status: "ok", uris: ["turn:isle.example:3478?transport=udp"] };
const OWN_PATH = { kind: "relay", label: "relay/udp → srflx/udp", relayHost: "isle.example" };

test("findCoturnService: Service, Name и вхождение coturn", () => {
	assert.equal(findCoturnService(null), null);
	assert.equal(findCoturnService([]), null);
	assert.equal(findCoturnService([{ Service: "relay", State: "running" }]), null);
	assert.equal(findCoturnService([{ Service: "coturn", State: "running" }]).State, "running");
	assert.equal(findCoturnService([{ Name: "ugolok-coturn-1", State: "running" }]).Name, "ugolok-coturn-1");
	assert.equal(findCoturnService([{ service: "Coturn", state: "exited" }]).state, "exited");
});

test("turnServiceView: из статуса — running и не running", () => {
	const up = turnServiceView({ services: [{ Service: "coturn", State: "running" }] });
	assert.equal(up.key, "profile.selfHosted.turnService");
	assert.equal(up.vars.state, "running");
	assert.equal(up.down, false);
	const down = turnServiceView({ services: [{ Service: "coturn", State: "exited" }] });
	assert.equal(down.down, true);
	assert.equal(down.vars.state, "exited");
});

test("turnServiceView: нет coturn, но креды выданы — не «неизвестно»", () => {
	const view = turnServiceView({
		services: [{ Service: "relay", State: "running" }],
		turnSnap: CREDS_OK,
	});
	assert.equal(view.key, "profile.selfHosted.turnServiceFromCreds");
});

test("turnServiceView: нет coturn, голос шёл через этот TURN", () => {
	const view = turnServiceView({
		services: [],
		mediaPath: OWN_PATH,
		ownHosts: ["isle.example"],
	});
	assert.equal(view.key, "profile.selfHosted.turnServiceFromCall");
});

test("turnServiceView: голос своего TURN важнее кредов", () => {
	const view = turnServiceView({
		turnSnap: CREDS_OK,
		mediaPath: OWN_PATH,
		ownHosts: ["isle.example"],
	});
	assert.equal(view.key, "profile.selfHosted.turnServiceFromCall");
});

test("turnServiceView: без следов службы — неизвестно", () => {
	assert.equal(turnServiceView({}).key, "profile.selfHosted.turnServiceMissing");
	assert.equal(
		turnServiceView({ turnSnap: { active: true, status: "unavailable" } }).key,
		"profile.selfHosted.turnServiceMissing",
	);
	assert.equal(
		turnServiceView({
			mediaPath: { kind: "relay", label: "relay/udp → host/udp", relayHost: "other.example" },
			ownHosts: ["isle.example"],
		}).key,
		"profile.selfHosted.turnServiceMissing",
	);
});
