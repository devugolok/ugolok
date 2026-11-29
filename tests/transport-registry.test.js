import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSubscriptionRegistry } from "../src/ui/signals/transport/registry.js";
import { readTransportSource, transportFunctionSource } from "./helpers/transport-source.js";

test("реестр подписок: слоты по имени, stopAll очищает все, names — занятые", () => {
	const registry = createSubscriptionRegistry();
	const subs = registry.slots;
	assert.equal(subs.groupMessage, undefined);
	subs.groupMessage = { id: 1 };
	subs.mirror = { id: 2 };
	subs.empty = null;
	assert.deepEqual(registry.names().sort(), ["groupMessage", "mirror"]);
	registry.stopAll();
	assert.equal(subs.groupMessage, undefined);
	assert.equal(subs.mirror, undefined);
	assert.deepEqual(registry.names(), []);
	subs.groupMessage = { id: 3 };
	assert.equal(registry.slots.groupMessage.id, 3, "тот же объект слотов после stopAll");
});

test("транспорт: постоянные подписчики только в реестре, teardown сбрасывает реестр", () => {
	const src = readTransportSource();
	assert.deepEqual(src.match(/^let \w+Subscriber\b.*$/gm) ?? [], [], "нет подписчиков-одиночек в переменных модуля");
	assert.match(transportFunctionSource("teardown"), /subscriptions\.stopAll\(\)/);
});
