import { test } from "node:test";
import assert from "node:assert/strict";
import { textAfterSend } from "../src/domain/content/comment-send.js";

test("textAfterSend: отправленное убирается, дописанное во время отправки остаётся", () => {
	assert.equal(textAfterSend("раз", "раз"), "");
	assert.equal(textAfterSend("раз\nдва", "раз"), "два");
	assert.equal(textAfterSend("раздва", "раз"), "два");
	assert.equal(textAfterSend("другое", "раз"), "другое");
	assert.equal(textAfterSend("", "раз"), "");
	assert.equal(textAfterSend("текст", ""), "текст");
});

