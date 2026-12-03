import { defineConfig } from "vite";
import preact from "@preact/preset-vite";

// Отдельный сервер стенда прокрутки: без relay и без сборки всего приложения.
export default defineConfig({
	plugins: [preact()],
	server: { host: "127.0.0.1", port: 4179, strictPort: true },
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
});
