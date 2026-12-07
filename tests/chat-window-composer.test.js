import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/ui/screens/chat/chat-window.jsx", import.meta.url), "utf8");

test("композер чата снимает лоток в onQueued, не после publish", () => {
	const bodyStart = src.indexOf("const releaseComposer = () => {");
	const sendAt = src.indexOf("await sendChatMessageAction(", bodyStart);
	const reset = src.indexOf("tray.reset()", bodyStart);
	const queued = src.indexOf("onQueued: releaseComposer", bodyStart);
	assert.ok(bodyStart > 0 && sendAt > bodyStart);
	assert.ok(reset > bodyStart && reset < sendAt, "tray.reset внутри releaseComposer, до ожидания сети");
	assert.ok(queued > sendAt);
});
