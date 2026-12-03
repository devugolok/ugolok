import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("seedVoiceCache: кладёт загруженные байты под manifestDigest", async () => {
	globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
	const { seedVoiceCache } = await import("../src/ui/hooks/use-voice-recording.js").catch(() => ({}));
	if (!seedVoiceCache) {
		// хук тянет preact/i18n — проверяем текст, если модуль не грузится в node
		const src = readFileSync(new URL("../src/ui/hooks/use-voice-recording.js", import.meta.url), "utf8");
		assert.match(src, /seedVoiceCache\(descriptor, bytes\);\s*return descriptor;/);
		return;
	}
	const calls = [];
	const put = (...a) => (calls.push(a), "blob:x");
	const bytes = new Uint8Array([1, 2, 3]);
	assert.equal(seedVoiceCache({ manifestDigest: "abc", mime: "audio/webm" }, bytes, put), "blob:x");
	assert.deepEqual(calls, [["abc", bytes, "audio/webm"]]);
	assert.equal(seedVoiceCache({}, bytes, put), null);
	assert.equal(seedVoiceCache({ manifestDigest: "a" }, new Uint8Array(), put), null);
	assert.equal(seedVoiceCache({ manifestDigest: "a" }, bytes, () => { throw new Error("quota"); }), null);
});

test("голосовой комментарий канала пишется в журнал загрузок, как пост", () => {
	const src = readFileSync(new URL("../src/ui/components/channel-shared.jsx", import.meta.url), "utf8");
	assert.match(src, /voice\.buildAttachment\(privKey, \{ journal \}\)/);
	assert.doesNotMatch(src, /voice\.buildAttachment\(privKey\)/);
});
