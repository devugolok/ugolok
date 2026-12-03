import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { micProblemFor } from "../src/ui/signals/call.js";

test("значок «микрофон выключен»: держится весь звонок, не в IDLE/ENDED, не в чужом звонке", () => {
	const p = { role: "callee", micError: "denied", sessionId: "s1" };
	assert.equal(micProblemFor({ name: "CONNECTED", sessionId: "s1" }, p), p);
	assert.equal(micProblemFor({ name: "RECONNECTING", sessionId: "s1" }, p), p);
	assert.equal(micProblemFor({ name: "CONNECTING", sessionId: "s1" }, p), p);
	assert.equal(micProblemFor({ name: "ENDED", sessionId: "s1" }, p), null);
	assert.equal(micProblemFor({ name: "IDLE", sessionId: null }, p), null);
	assert.equal(micProblemFor({ name: "CONNECTED", sessionId: "s2" }, p), null);
	assert.equal(micProblemFor({ name: "CONNECTED", sessionId: "s1" }, null), null);
});

test("call-overlay: значок в карточке вызова, при соединении и в плашке звонка; ключ во всех локалях", () => {
	const src = readFileSync(new URL("../src/ui/components/call-overlay.jsx", import.meta.url), "utf8");
	assert.equal((src.match(/<MicOffBadge call=\{call\} \/>/g) ?? []).length, 3);
	for (const loc of ["de", "en", "es", "fr", "it", "ja", "nl", "pl", "pt", "ru", "tr", "zh"]) {
		const d = JSON.parse(readFileSync(new URL(`../src/ui/i18n/locales/${loc}.json`, import.meta.url), "utf8"));
		assert.ok(d.call.mic.indicator, loc);
	}
});
