import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { discoveryExpiryProblem, DISCOVERY_MAX_TTL_SEC, DISCOVERY_CLOCK_SLACK_SEC } from "../src/domain/discovery/discovery-expiry.js";
import { buildDiscoveryEvent, parseDiscoveryEvent } from "../src/domain/discovery/discovery.js";
import { decide } from "../server/strfry/write-policy.mjs";

const PRIV = new Uint8Array(32).fill(9);
const NOW = 1_800_000_000;

function raw({ visible = true, visibleUntil, expiration, createdAt = NOW }) {
	const tags = [["d", "discovery"]];
	if (expiration !== undefined) tags.push(["expiration", String(expiration)]);
	return { id: "f".repeat(64), pubkey: "a".repeat(64), kind: 30073, created_at: createdAt, tags, content: JSON.stringify({ visible, visibleUntil, showChannels: false, showRules: false, channels: [], bio: "" }) };
}

function relay(event) {
	return decide({ type: "new", event, sourceType: "IP4", sourceInfo: "203.0.113.5" }, { whitelist: new Set(["*"]), peers: null, stopwords: [], policy: { mode: "open" } });
}

test("discoveryExpiryProblem: сутки из UI проходят, скрытая карточка без срока проходит", () => {
	assert.equal(discoveryExpiryProblem(buildDiscoveryEvent(PRIV, { visible: true, channels: [], visibleUntil: NOW + 86400 }, NOW)), null);
	assert.equal(discoveryExpiryProblem(buildDiscoveryEvent(PRIV, { visible: true, channels: [], visibleUntil: NOW + 600 }, NOW)), null);
	assert.equal(discoveryExpiryProblem(buildDiscoveryEvent(PRIV, { visible: false, channels: [], visibleUntil: 0 }, NOW)), null);
	assert.equal(discoveryExpiryProblem(raw({ visible: false, visibleUntil: 0, expiration: NOW + 60 })), null);
	assert.equal(discoveryExpiryProblem({ kind: 30073, content: "не json", tags: [] }), null);
});

test("discoveryExpiryProblem: нет expiration / не совпадает / дальше суток + 60 с", () => {
	assert.equal(discoveryExpiryProblem(raw({ visibleUntil: NOW + 600 })), "missing-expiration");
	assert.equal(discoveryExpiryProblem(raw({ visibleUntil: NOW + 600, expiration: "abc" })), "missing-expiration");
	assert.equal(discoveryExpiryProblem(raw({ visibleUntil: NOW + 600, expiration: NOW + 700 })), "expiration-mismatch");
	const edge = NOW + DISCOVERY_MAX_TTL_SEC + DISCOVERY_CLOCK_SLACK_SEC;
	assert.equal(discoveryExpiryProblem(raw({ visibleUntil: edge, expiration: edge })), null);
	assert.equal(discoveryExpiryProblem(raw({ visibleUntil: edge + 1, expiration: edge + 1 })), "expiration-too-far");
	assert.equal(discoveryExpiryProblem(raw({ visibleUntil: NOW + 365 * 86400, expiration: NOW + 365 * 86400 })), "expiration-too-far");
});

test("write-policy: видимая карточка со сроком дальше суток / без expiration отклоняется", () => {
	assert.equal(relay(raw({ visibleUntil: NOW + 3600, expiration: NOW + 3600 })).action, "accept");
	const far = relay(raw({ visibleUntil: NOW + 7 * 86400, expiration: NOW + 7 * 86400 }));
	assert.equal(far.action, "reject");
	assert.match(far.msg, /expiration-too-far/);
	assert.match(relay(raw({ visibleUntil: NOW + 600 })).msg, /missing-expiration/);
	assert.match(relay(raw({ visibleUntil: NOW + 600, expiration: NOW + 601 })).msg, /expiration-mismatch/);
	assert.equal(relay(raw({ visible: false, visibleUntil: 0 })).action, "accept");
	// другие kind'ы правило не трогает
	assert.equal(relay({ ...raw({ visibleUntil: NOW + 7 * 86400 }), kind: 1 }).action, "accept");
});

test("parseDiscoveryEvent: то же правило на клиенте (чужое реле без плагина)", () => {
	assert.throws(() => parseDiscoveryEvent(raw({ visibleUntil: NOW + 7 * 86400, expiration: NOW + 7 * 86400 })), /expiration-too-far/);
	assert.throws(() => parseDiscoveryEvent(raw({ visibleUntil: NOW + 600 })), /missing-expiration/);
	assert.equal(parseDiscoveryEvent(raw({ visibleUntil: NOW + 600, expiration: NOW + 600 })).visibleUntil, NOW + 600);
	assert.equal(parseDiscoveryEvent(raw({ visible: false, visibleUntil: 0 })).visible, false);
});

test("deploy-env.sh кладёт в контейнер реле каждый модуль discovery, который импортирует write-policy", () => {
	const policy = readFileSync("server/strfry/write-policy.mjs", "utf8");
	const deploy = readFileSync("scripts/deploy-env.sh", "utf8");
	const imports = [...policy.matchAll(/from "\.\.\/\.\.\/src\/domain\/discovery\/([^"]+)"/g)].map((m) => m[1]);
	assert.ok(imports.includes("discovery-expiry.js"));
	const copyLine = deploy.split("\n").find((l) => l.includes("for f in wordfilter.js"));
	const restartLine = deploy.split("\n").find((l) => l.includes("RELAY_FILES+=("));
	for (const f of imports) {
		assert.ok(copyLine.split(/\s+/).includes(f), `${f} не копируется в policy/`);
		assert.ok(restartLine.includes(`src/domain/discovery/${f}`), `${f} не перезапускает relay при изменении`);
	}
});
