import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Компоненты без DOM-окружения не рендерим — проверяем по исходнику, что
// индикатор TURN не красится в «недоступен» до появления ключа сеанса.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");

test("боковая панель: до ключа TURN — «проверка…», с ключом проверяется сразу", () => {
	const src = read("src/ui/signals/service-health.js") + read("src/ui/signals/service-health-core.js");
	assert.match(src, /hasTurnAuthKey\(\)/);
	assert.match(src, /return \{ pending: true \}/);
	assert.match(src, /applyProbeResult\(current, result/, "pending уходит в service-health-state.js -> «проверка…»");
	assert.match(src, /\}, onTurnAuthKeyChange[,)]/, "проба TURN подписана на появление ключа");
});

test("экран входа: официальный TURN до входа — «проверится после входа», не «нет ответа»", () => {
	const src = read("src/ui/components/connection-endpoints.jsx");
	assert.match(src, /turnCredentialsUrl && !hasTurnAuthKey\(\)/);
	assert.match(src, /afterLogin: true/);
	assert.match(src, /unlock\.main\.connection\.turnAfterLogin/);
});

test("блокировка сбрасывает ключ подписи TURN", () => {
	const src = read("src/ui/signals/auth.js");
	assert.match(src, /setTurnAuthKey\(null\)/);
});
