import { test } from "node:test";
import assert from "node:assert/strict";
import { lightMode, readLightMode, attachStartLight, startLayoutClass } from "../src/ui/screens/unlock/start-light.js";

test("startLayoutClass: бумага только в светлой теме, диван в тёмной", () => {
	assert.equal(startLayoutClass({ theme: "light" }), "auth-layout--light auth-layout--paper");
	assert.equal(startLayoutClass({ theme: "dark" }), "auth-layout--light");
	assert.equal(startLayoutClass({ still: true, theme: "light" }), "auth-layout--light auth-layout--still auth-layout--paper");
	assert.equal(startLayoutClass({ still: true, theme: "dark" }), "auth-layout--light auth-layout--still");
});

test("lightMode: слабое устройство или экономия трафика — свет без движения", () => {
	assert.equal(lightMode({}), "full");
	assert.equal(lightMode({ deviceMemory: 8, cores: 8 }), "full");
	assert.equal(lightMode({ saveData: true, deviceMemory: 8, cores: 8 }), "still");
	assert.equal(lightMode({ deviceMemory: 2 }), "still");
	assert.equal(lightMode({ deviceMemory: 0.5 }), "still");
	assert.equal(lightMode({ cores: 2 }), "still");
	assert.equal(lightMode({ cores: 4, deviceMemory: 4 }), "full");
});

test("readLightMode: читает navigator.connection.saveData, deviceMemory, hardwareConcurrency; неизвестное — не повод отключать", () => {
	assert.equal(readLightMode({}), "full");
	assert.equal(readLightMode({ connection: { saveData: true } }), "still");
	assert.equal(readLightMode({ deviceMemory: 1 }), "still");
	assert.equal(readLightMode({ hardwareConcurrency: 8, deviceMemory: 8 }), "full");
});

function fakeDoc(hidden) {
	const attrs = new Set();
	const listeners = new Set();
	return {
		hidden,
		attrs,
		listeners,
		documentElement: { setAttribute: (n) => attrs.add(n), removeAttribute: (n) => attrs.delete(n) },
		addEventListener: (type, fn) => type === "visibilitychange" && listeners.add(fn),
		removeEventListener: (type, fn) => type === "visibilitychange" && listeners.delete(fn),
	};
}

test("attachStartLight: пауза в скрытой вкладке, одна подписка, всё снимается при выходе", () => {
	const doc = fakeDoc(false);
	const off = attachStartLight(doc);
	assert.equal(doc.listeners.size, 1);
	assert.equal(doc.attrs.has("data-light-paused"), false);
	doc.hidden = true;
	[...doc.listeners].forEach((fn) => fn());
	assert.equal(doc.attrs.has("data-light-paused"), true);
	doc.hidden = false;
	[...doc.listeners].forEach((fn) => fn());
	assert.equal(doc.attrs.has("data-light-paused"), false);
	doc.hidden = true;
	[...doc.listeners].forEach((fn) => fn());
	off();
	assert.equal(doc.listeners.size, 0);
	assert.equal(doc.attrs.has("data-light-paused"), false);
});

test("attachStartLight: экран открыт в скрытой вкладке — сразу на паузе", () => {
	const doc = fakeDoc(true);
	attachStartLight(doc);
	assert.equal(doc.attrs.has("data-light-paused"), true);
});
