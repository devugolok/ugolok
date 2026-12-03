import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { spawnDevice } from "./scenario.js";

const SILENT_CHILD = fileURLToPath(new URL("./silent-child.js", import.meta.url));

test("N8: call отклоняется, если потомок молчит", async () => {
	const device = spawnDevice({ callTimeoutMs: 40, script: SILENT_CHILD });
	try {
		await assert.rejects(() => device.call("ping"), /timed out: ping/);
	} finally {
		device.kill();
	}
});
