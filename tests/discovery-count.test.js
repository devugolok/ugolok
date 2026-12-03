import "fake-indexeddb/auto";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/core/store/database.js";
import { discoveryProfiles, refreshDiscoveryProfiles } from "../src/ui/signals/contacts.js";

const OWNER = "a".repeat(64);
const PEER = "b".repeat(64);

before(async () => {
	await db.open();
});

beforeEach(async () => {
	await db.table("discoveryProfiles").clear();
	await db.table("discoveryHidden").clear();
	discoveryProfiles.value = [];
});

after(() => {
	db.close();
});

test("карточка с visibleUntil в прошлом не входит в счётчик", async () => {
	const now = Math.floor(Date.now() / 1000);
	await db.table("discoveryProfiles").put({
		pubkey: PEER,
		visible: true,
		visibleUntil: now - 5,
		showChannels: false,
		showRules: false,
		channels: [],
		bio: "",
		updatedAt: now - 5,
	});
	await refreshDiscoveryProfiles(OWNER);
	assert.equal(discoveryProfiles.value.length, 0);
});

test("живая карточка незнакомца входит в счётчик", async () => {
	const now = Math.floor(Date.now() / 1000);
	await db.table("discoveryProfiles").put({
		pubkey: PEER,
		visible: true,
		visibleUntil: now + 600,
		showChannels: false,
		showRules: false,
		channels: [],
		bio: "",
		updatedAt: now,
	});
	await refreshDiscoveryProfiles(OWNER);
	assert.equal(discoveryProfiles.value.length, 1);
});
