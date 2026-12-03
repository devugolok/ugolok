import { test } from "node:test";
import assert from "node:assert/strict";
import { detectOsFromHints, isCoarsePointerDevice } from "../src/platform/device-hints.js";

test("detectOsFromHints: Android / iPhone / Windows / macOS / Linux", () => {
	assert.equal(detectOsFromHints({ userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/129.0" }), "android");
	assert.equal(detectOsFromHints({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }), "ios");
	assert.equal(detectOsFromHints({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }), "windows");
	assert.equal(detectOsFromHints({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 }), "macos");
	assert.equal(detectOsFromHints({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }), "linux");
});

test("detectOsFromHints: iPadOS masquerade + userAgentData.platform", () => {
	assert.equal(
		detectOsFromHints({
			userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15",
			platform: "MacIntel",
			maxTouchPoints: 5,
		}),
		"ios",
	);
	assert.equal(detectOsFromHints({ userAgent: "", userAgentDataPlatform: "Windows" }), "windows");
	assert.equal(detectOsFromHints({ userAgent: "", userAgentDataPlatform: "macOS" }), "macos");
	assert.equal(detectOsFromHints({ userAgent: "", userAgentDataPlatform: "Android" }), "android");
});

test("isCoarsePointerDevice опирается на matchMedia, не на UA", () => {
	assert.equal(
		isCoarsePointerDevice({
			matchMedia: (q) => ({ matches: q.includes("pointer: coarse") }),
		}),
		true,
	);
	assert.equal(
		isCoarsePointerDevice({
			matchMedia: () => ({ matches: false }),
		}),
		false,
	);
	assert.equal(isCoarsePointerDevice({ matchMedia: null }), false);
});
