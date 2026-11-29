import { test } from "node:test";
import assert from "node:assert/strict";
import { transportFunctionSource } from "./helpers/transport-source.js";

test("fetchDiscoveryProfiles не делает bulkDelete по снимку EOSE (регрессия T3)", () => {
	const fn = transportFunctionSource("fetchDiscoveryProfiles");
	assert.equal(fn.includes(".bulkDelete("), false, "T3: реконсиляция удалением по первому EOSE запрещена");
	// удаление по снимку — только через planDiscoverySnapshot и только при полном
	// снимке (одно read-реле), см. tests/discovery-snapshot.test.js
	assert.match(fn, /complete: isCompleteDiscoverySnapshot\((?:ctx\.)?connection, events\)/);
	assert.match(fn, /applyDiscoveryPlan\(/);
});
