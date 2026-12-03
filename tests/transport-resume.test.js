import { test } from "node:test";
import assert from "node:assert/strict";
import { createResumeTrigger, installResumeSources } from "../src/ui/signals/transport-resume.js";

function fakeTarget() {
	const map = new Map();
	return {
		addEventListener: (n, f) => map.set(n, [...(map.get(n) ?? []), f]),
		removeEventListener: (n, f) => map.set(n, (map.get(n) ?? []).filter((x) => x !== f)),
		emit: (n, e) => (map.get(n) ?? []).forEach((f) => f(e)),
		count: (n) => (map.get(n) ?? []).length,
	};
}

test("createResumeTrigger: первый сигнал сразу, дребезг в пределах остывания гасится", () => {
	let t = 1000;
	const seen = [];
	const trigger = createResumeTrigger({ onResume: (r) => seen.push(r), cooldownMs: 2000, now: () => t });
	assert.equal(trigger("resume"), true);
	t += 100;
	assert.equal(trigger("online"), false, "online сразу за resume — тот же проход");
	t += 2000;
	assert.equal(trigger("online"), true);
	assert.deepEqual(seen, ["resume", "online"]);
});

test("createResumeTrigger: сбой обработчика не отключает следующие сигналы", () => {
	let t = 0;
	let calls = 0;
	const trigger = createResumeTrigger({
		onResume: () => {
			calls++;
			throw new Error("boom");
		},
		cooldownMs: 10,
		now: () => t,
	});
	trigger("a");
	t = 100;
	trigger("b");
	assert.equal(calls, 2);
});

test("installResumeSources: lifecycle платформы — основной путь; offline не будит; снятие отписывает", () => {
	const reasons = [];
	let resumeCb;
	let netCb;
	let offs = 0;
	const platform = {
		lifecycle: {
			onResume: (cb) => ((resumeCb = cb), () => offs++),
			onNetworkChange: (cb) => ((netCb = cb), () => offs++),
		},
	};
	const doc = fakeTarget();
	const win = fakeTarget();
	const off = installResumeSources({ trigger: (r) => reasons.push(r), platform, doc, win });
	assert.equal(doc.count("visibilitychange"), 0, "запасной путь не нужен");
	assert.equal(win.count("online"), 0);
	resumeCb();
	netCb(false);
	netCb(true);
	win.emit("pageshow", { persisted: false });
	win.emit("pageshow", { persisted: true });
	assert.deepEqual(reasons, ["resume", "online", "pageshow"]);
	off();
	assert.equal(offs, 2);
	assert.equal(win.count("pageshow"), 0);
});

test("installResumeSources: lifecycle не реализован (бросает) — события страницы напрямую", () => {
	const reasons = [];
	const boom = () => {
		throw new Error("не реализовано");
	};
	const doc = fakeTarget();
	doc.visibilityState = "hidden";
	const win = fakeTarget();
	const off = installResumeSources({
		trigger: (r) => reasons.push(r),
		platform: { lifecycle: { onResume: boom, onNetworkChange: boom } },
		doc,
		win,
	});
	doc.emit("visibilitychange");
	doc.visibilityState = "visible";
	doc.emit("visibilitychange");
	win.emit("online");
	assert.deepEqual(reasons, ["visible", "online"]);
	off();
	assert.equal(doc.count("visibilitychange"), 0);
	assert.equal(win.count("online"), 0);
});
