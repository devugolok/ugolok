import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readServiceWorkerStatus } from "../src/ui/screens/diagnostics-status.js";

// Экран «Диагностика» больше не регистрирует Service Worker при каждом открытии (лишняя проверка
// service-worker.js на сервере и запуск обновления/перезагрузки просто от захода на экран) —
// только читает регистрацию, сделанную main.jsx.

function container({ reg = null, ready = null } = {}) {
	const calls = { register: 0, getRegistration: 0 };
	return {
		calls,
		register: async () => {
			calls.register += 1;
			return reg;
		},
		getRegistration: async () => {
			calls.getRegistration += 1;
			return reg;
		},
		ready: ready ?? new Promise(() => {}),
	};
}

test("есть регистрация — статус из неё, register() не вызывается", async () => {
	const c = container({ reg: { active: {} } });
	const st = await readServiceWorkerStatus(c);
	assert.deepEqual(st, { kind: "ok", key: "diagnostics.status.swRegistered", params: { state: { key: "diagnostics.status.swState.active" } } });
	assert.equal(c.calls.register, 0);
	assert.equal(c.calls.getRegistration, 1);
});

test("регистрации ещё нет — ждём ready (main.jsx регистрирует при запуске)", async () => {
	const c = container({ ready: Promise.resolve({ installing: {} }) });
	const st = await readServiceWorkerStatus(c, { waitMs: 50 });
	assert.equal(st.params.state.key, "diagnostics.status.swState.installing");
	assert.equal(c.calls.register, 0);
});

test("регистрации нет и не появилась — «не зарегистрирован», без своей регистрации", async () => {
	const c = container();
	const st = await readServiceWorkerStatus(c, { waitMs: 20 });
	assert.deepEqual(st, { kind: "error", key: "diagnostics.status.swNotRegistered", params: undefined });
	assert.equal(c.calls.register, 0);
});

test("в коде экрана диагностики нет serviceWorker.register — регистрация одна, в main.jsx", () => {
	const screen = readFileSync(new URL("../src/ui/screens/diagnostics.jsx", import.meta.url), "utf8") + readFileSync(new URL("../src/ui/screens/diagnostics-status.js", import.meta.url), "utf8");
	assert.doesNotMatch(screen, /\.register\(/);
	const main = readFileSync(new URL("../src/main.jsx", import.meta.url), "utf8");
	assert.match(main, /serviceWorker\s*\.register\(/);
});
