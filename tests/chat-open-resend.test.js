import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldOfferChatOpenResend, CHAT_OPEN_RESEND_AFTER_MS } from "../src/domain/messaging/chat-open-resend.js";

test("повтор приглашения в чат предлагается только спустя минуту", () => {
	const sentAt = 1_000_000;
	const nowMs = sentAt * 1000;
	assert.equal(shouldOfferChatOpenResend(sentAt, nowMs), false);
	assert.equal(shouldOfferChatOpenResend(sentAt, nowMs + CHAT_OPEN_RESEND_AFTER_MS - 1), false);
	assert.equal(shouldOfferChatOpenResend(sentAt, nowMs + CHAT_OPEN_RESEND_AFTER_MS), true);
	assert.equal(shouldOfferChatOpenResend(null, nowMs), false);
	assert.equal(shouldOfferChatOpenResend(Number.NaN, nowMs), false);
});
