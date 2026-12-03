import { test } from "node:test";
import assert from "node:assert/strict";
import { detectVisitorPlatform } from "../src/ui/visitor-platform.js";

const UA = {
	android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36",
	iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
	ipadDesktop: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
	windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36",
	linux: "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0",
	chromeos: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36",
};

test("Android — не Linux, хотя в UA есть Linux", () => {
	assert.equal(detectVisitorPlatform({ userAgent: UA.android, platform: "Linux armv8l" }), "android");
});

test("iPhone и iPad, притворяющийся Mac'ом (сенсорный экран)", () => {
	assert.equal(detectVisitorPlatform({ userAgent: UA.iphone, platform: "iPhone" }), "ios");
	assert.equal(detectVisitorPlatform({ userAgent: UA.ipadDesktop, platform: "MacIntel", maxTouchPoints: 5 }), "ios");
});

test("настоящий Mac — без сенсорного экрана", () => {
	assert.equal(detectVisitorPlatform({ userAgent: UA.ipadDesktop, platform: "MacIntel", maxTouchPoints: 0 }), "macos");
	assert.equal(detectVisitorPlatform({ userAgent: "", platform: "macOS" }), "macos");
});

test("Windows и Linux", () => {
	assert.equal(detectVisitorPlatform({ userAgent: UA.windows, platform: "Win32" }), "windows");
	assert.equal(detectVisitorPlatform({ userAgent: UA.linux, platform: "Linux x86_64" }), "linux");
});

test("ChromeOS и неизвестное — other (сборки под них нет)", () => {
	assert.equal(detectVisitorPlatform({ userAgent: UA.chromeos, platform: "" }), "other");
	assert.equal(detectVisitorPlatform({}), "other");
});

test("platform из userAgentData без android в UA", () => {
	assert.equal(detectVisitorPlatform({ userAgent: "Mozilla/5.0", platform: "Android" }), "android");
});
