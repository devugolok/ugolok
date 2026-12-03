// Общая подготовка UI-тестов: после каждого теста размонтировать отрисованное, вернуть таймеры.
import { afterEach, beforeEach, vi } from "vitest";
import { cleanup } from "@testing-library/preact";
import "fake-indexeddb/auto";

// Сети в UI-тестах нет: fetch (например, latest.json на странице «Скачать») отвечает 404 —
// так же, как недоступный сервер, и без попыток соединиться с localhost.
beforeEach(() => {
	vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
});

afterEach(() => {
	vi.unstubAllGlobals();
	cleanup();
	vi.useRealTimers();
});
