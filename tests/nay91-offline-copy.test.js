import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { publish } from "../src/ui/signals/transport/outbox-bridge.js";
import { errorMessage, setLocale } from "../src/ui/signals/i18n.js";

test("NAY-91: обрыв сети на английском не показывает внутреннюю фразу ensureConnected", async () => {
	setLocale("en");
	await assert.rejects(publish({}), (err) => {
		assert.equal(err.key, "errors.noConnection");
		const shown = errorMessage(err);
		assert.equal(/ensureConnected|вызовите/.test(shown), false, shown);
		assert.match(shown, /connection/i);
		return true;
	});
	setLocale("ru");
	await assert.rejects(publish({}), (err) => {
		const shown = errorMessage(err);
		assert.equal(/ensureConnected|вызовите/.test(shown), false, shown);
		assert.match(shown, /Нет соединения/);
		return true;
	});
});
