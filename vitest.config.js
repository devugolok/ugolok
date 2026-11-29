// Настоящие тесты интерфейса (frontend-guide.md §4): компонент рендерится в лёгком DOM (happy-dom),
// тест нажимает кнопки как человек и проверяет, что видно. Только папка tests/ui; остальные тесты —
// node --test (npm test запускает оба). Define-константы сборки — тестовые значения веб-сборки.
import { defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";

export default defineConfig({
	plugins: [preact()],
	define: {
		__TARGET__: JSON.stringify("web"),
		__APP_VERSION__: JSON.stringify("0.0.0-test"),
		__BUILD_HASH__: JSON.stringify("test"),
		__BUILD_DEFAULT_RELAYS__: JSON.stringify([]),
		__BUILD_BOOTSTRAP_RELAYS__: JSON.stringify([]),
		__BUILD_DEFAULT_BLOSSOM_SERVERS__: JSON.stringify([]),
		__BUILD_DEFAULT_ICE_SERVERS__: JSON.stringify([]),
		__BUILD_ADMIN_PUBKEY__: JSON.stringify(""),
		__BUILD_SITE_URL__: JSON.stringify("https://ugolok.test/"),
		__BUILD_CONFIG_KEYS__: JSON.stringify([]),
		__BUILD_CONFIG_MIRRORS__: JSON.stringify([]),
		__BUILD_CONFIG_AUDIENCE__: JSON.stringify(""),
		__BUILD_CONFIG_MODE__: JSON.stringify("transitional"),
	},
	test: {
		environment: "happy-dom",
		include: ["tests/ui/**/*.test.{js,jsx}"],
		setupFiles: ["tests/ui/setup.js"],
		// Один runner на VPS (2 ГБ): без параллельных воркеров.
		pool: "forks",
		maxWorkers: 1,
		fileParallelism: false,
		css: false,
	},
});
