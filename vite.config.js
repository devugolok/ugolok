import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { readFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { injectCspMeta } from "./scripts/csp-meta.mjs";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildHelpPages } from "./scripts/help-pages.mjs";
import { rewriteIndexHtml } from "./scripts/seo-early-intro.mjs";

// Э1.5/§4.3 — platform.info().appVersion (экран «Диагностика»): версия из
// package.json, отдельно от BUILD_HASH (тот — git-идентификатор сборки, этот —
// человекочитаемый semver, каким его увидит стор на Э3/Э4).
const APP_VERSION = JSON.parse(readFileSync("package.json", "utf8")).version;

// Метка сборки для версионирования cache (F-OF-06: ugolok-cache-v{BUILD_HASH}).
// ВАЖНО: это НЕ хеш содержимого index.html для NF-18 — тот считается ПОСТ-сборки
// в scripts/release-hash.sh. Здесь — build-time идентификатор, не content-hash.
const BUILD_HASH =
    process.env.BUILD_HASH ??
    (() => {
        try {
            return execSync("git rev-parse --short HEAD").toString().trim();
        } catch {
            return "dev";
        }
    })();

// Поднимает локальный strfry (server/strfry/) вместе с `vite dev`, чтобы
// диагностика всегда имела живой relay, а не таймаутила на "disconnected"
// без ручного запуска run.sh отдельным терминалом. apply:"serve" — на
// build/preview не действует, дефолт-relay продакшн-сборки не трогает.
function devRelayPlugin() {
    const strfryBinary = fileURLToPath(
        new URL("./server/strfry/strfry-src/strfry", import.meta.url),
    );
    const dbDir = fileURLToPath(
        new URL("./server/strfry/strfry-db", import.meta.url),
    );
    const runScript = fileURLToPath(
        new URL("./server/strfry/run.sh", import.meta.url),
    );
    let child;
    return {
        name: "ugolok:dev-relay",
        apply: "serve",
        configureServer(server) {
            if (!existsSync(strfryBinary)) {
                server.config.logger.warn(
                    "[ugolok:dev-relay] strfry не собран (см. server/README.md) — диагностика останется без живого relay.",
                );
                return;
            }
            if (!existsSync(dbDir)) mkdirSync(dbDir, { recursive: true });

            child = spawn(runScript, [], { stdio: ["ignore", "pipe", "pipe"] });
            child.stdout.on("data", (d) =>
                process.stdout.write(`[strfry] ${d}`),
            );
            child.stderr.on("data", (d) =>
                process.stderr.write(`[strfry] ${d}`),
            );
            child.on("exit", (code, signal) => {
                if (code !== 0 && signal !== "SIGTERM") {
                    // Частая причина — порт 7777 уже занят другим strfry (запущен вручную
                    // или другим `vite dev`); не роняем dev-сервер из-за этого.
                    // code=134 / dyld «Library not loaded» — Homebrew обновил secp256k1
                    // (или lmdb/libuv): бинарник собран против старого .dylib.
                    // Лечится `server/strfry/setup.sh` (теперь делает make, не skip).
                    server.config.logger.warn(
                        `[ugolok:dev-relay] strfry завершился (code=${code}). Если dyld «Library not loaded» — server/strfry/setup.sh.`,
                    );
                }
            });
            const stop = () => {
                if (child && !child.killed) child.kill();
            };
            process.once("exit", stop);
            server.httpServer?.once("close", stop);
        },
    };
}

// Этап 28, довесок — тот же принцип, что devRelayPlugin выше, для тестового
// Blossom-сервера (server/blossom/). Отдельная функция, не параметризация общей —
// разные бинарники/пути/готовностные проверки, дублирование проще читать, чем
// разбирать общий helper с двумя режимами.
function devBlossomPlugin() {
    const blossomBinary = fileURLToPath(
        new URL("./server/blossom/blossom-src/bin/app", import.meta.url),
    );
    const dbDir = fileURLToPath(
        new URL("./server/blossom/blossom-db", import.meta.url),
    );
    const runScript = fileURLToPath(
        new URL("./server/blossom/run.sh", import.meta.url),
    );
    let child;
    return {
        name: "ugolok:dev-blossom",
        apply: "serve",
        configureServer(server) {
            if (!existsSync(blossomBinary)) {
                server.config.logger.warn(
                    "[ugolok:dev-blossom] Blossom-сервер не собран (см. server/README.md) — вложения останутся без живого сервера.",
                );
                return;
            }
            if (!existsSync(dbDir)) mkdirSync(dbDir, { recursive: true });

            child = spawn(runScript, [], { stdio: ["ignore", "pipe", "pipe"] });
            child.stdout.on("data", (d) =>
                process.stdout.write(`[blossom] ${d}`),
            );
            child.stderr.on("data", (d) =>
                process.stderr.write(`[blossom] ${d}`),
            );
            child.on("exit", (code, signal) => {
                if (code !== 0 && signal !== "SIGTERM") {
                    // Частая причина — порт 8080 уже занят другим blossom (запущен вручную
                    // или другим `vite dev`); не роняем dev-сервер из-за этого.
                    server.config.logger.warn(
                        `[ugolok:dev-blossom] blossom завершился (code=${code}).`,
                    );
                }
            });
            const stop = () => {
                if (child && !child.killed) child.kill();
            };
            process.once("exit", stop);
            server.httpServer?.once("close", stop);
        },
    };
}

function devTurnPlugin() {
    const runScript = fileURLToPath(
        new URL("./server/coturn/run.sh", import.meta.url),
    );
    let child;
    return {
        name: "ugolok:dev-turn",
        apply: "serve",
        configureServer(server) {
            if (!existsSync(runScript)) {
                server.config.logger.warn(
                    "[ugolok:dev-turn] coturn не установлен (см. server/README.md) — ICE останется без локального TURN.",
                );
                return;
            }

            child = spawn(runScript, [], { stdio: ["ignore", "pipe", "pipe"] });
            child.stdout.on("data", (d) =>
                process.stdout.write(`[coturn] ${d}`),
            );
            child.stderr.on("data", (d) =>
                process.stderr.write(`[coturn] ${d}`),
            );
            child.on("exit", (code, signal) => {
                if (code !== 0 && signal !== "SIGTERM") {
                    server.config.logger.warn(
                        `[ugolok:dev-turn] coturn завершился (code=${code}).`,
                    );
                }
            });
            const stop = () => {
                if (child && !child.killed) child.kill();
            };
            process.once("exit", stop);
            server.httpServer?.once("close", stop);
        },
    };
}

// Дефолт локального острова (localhost) для serve и build: локальный strfry.
// Настоящий деплой обязан переопределить через BUILD_DEFAULT_RELAYS.
function buildDefaultRelays() {
    if (process.env.BUILD_DEFAULT_RELAYS)
        return JSON.parse(process.env.BUILD_DEFAULT_RELAYS);
    return ["ws://127.0.0.1:7777"];
}

// Этап 61 — отдельная env-ручка на будущее (когда bootstrap-координатор
// ugolok.tech разойдётся с собственным relay пользователя). Сегодня это
// физически один сервер — дефолт совпадает с buildDefaultRelays.
// Настоящий деплой — через BUILD_BOOTSTRAP_RELAYS.
function buildBootstrapRelays() {
    if (process.env.BUILD_BOOTSTRAP_RELAYS)
        return JSON.parse(process.env.BUILD_BOOTSTRAP_RELAYS);
    return buildDefaultRelays();
}

// Дефолт локального острова (localhost) для serve и build: server/blossom/.
// Настоящий деплой обязан переопределить через BUILD_DEFAULT_BLOSSOM_SERVERS.
function buildDefaultBlossomServers() {
    if (process.env.BUILD_DEFAULT_BLOSSOM_SERVERS)
        return JSON.parse(process.env.BUILD_DEFAULT_BLOSSOM_SERVERS);
    return ["http://127.0.0.1:8080"];
}

// Дефолт локального острова (localhost) для serve и build: свой STUN/TURN
// первым, Google STUN как fallback. Настоящий деплой обязан переопределить
// через BUILD_DEFAULT_ICE_SERVERS, добавив свой coturn ПЕРВЫМ.
function buildDefaultIceServers() {
    if (process.env.BUILD_DEFAULT_ICE_SERVERS)
        return JSON.parse(process.env.BUILD_DEFAULT_ICE_SERVERS);
    return [
        { urls: "stun:127.0.0.1:3478" },
        {
            urls: "turn:127.0.0.1:3478",
            username: "ugolok",
            credential: "ugolok-dev",
        },
    ];
}

// CONTRACTS.md §DISCOVERY, T9 — пустая строка по умолчанию: self-hosted
// инстанс без назначенного админа не должен показывать нерабочую кнопку
// "Пожаловаться" (VisibilitySection/discovery.jsx проверяет непустоту).
// К1 — адрес сайта в ссылках-приглашениях нативных сборок (src/config.js).
function buildSiteUrl() {
    return process.env.BUILD_SITE_URL || "https://ugolok.tech/";
}

// Подписанный config (docs/config.md, «Подписанный конфиг»): публичные ключи, зеркала и режим
// вшиваются в бандл. Источник — deploy/config-keys.json; BUILD_CONFIG_KEYS (JSON-массив) переопределяет
// ключи (для e2e с тестовыми ключами). Записи placeholder:true клиент игнорирует.
function readConfigKeysFile() {
    try {
        return JSON.parse(readFileSync("deploy/config-keys.json", "utf8"));
    } catch {
        return {};
    }
}

function buildConfigKeys() {
    if (process.env.BUILD_CONFIG_KEYS) {
        const parsed = JSON.parse(process.env.BUILD_CONFIG_KEYS);
        if (!Array.isArray(parsed)) throw new Error("BUILD_CONFIG_KEYS: ожидался JSON-массив");
        return parsed;
    }
    const keys = readConfigKeysFile().keys;
    return Array.isArray(keys) ? keys : [];
}

function buildConfigMirrors(target) {
    if (process.env.BUILD_CONFIG_MIRRORS) {
        return process.env.BUILD_CONFIG_MIRRORS.split(",").map((s) => s.trim()).filter(Boolean);
    }
    const file = readConfigKeysFile();
    const list = target === "web" ? file.mirrors : file.nativeMirrors;
    return Array.isArray(list) ? list : [];
}

function buildConfigMode() {
    return process.env.CONFIG_SIGNED_MODE === "strict" ? "strict" : "transitional";
}

function emitContentSecurityPolicy() {
    let outDir = "dist";
    return {
        name: "ugolok:csp",
        apply: "build",
        enforce: "post",
        configResolved(config) {
            outDir = config.build.outDir;
        },
        closeBundle() {
            const file = join(outDir, "index.html");
            if (!existsSync(file)) return;
            writeFileSync(file, injectCspMeta(readFileSync(file, "utf8")));
        },
    };
}

function buildAdminPubkey() {
    return process.env.BUILD_ADMIN_PUBKEY ?? "";
}

// Этап E, найдено живой проверкой пользователя — в dev SW вообще не
// регистрировался (main.jsx: `if (!import.meta.env.DEV)`), поэтому
// /files-content/* улетал в SPA-фолбэк index.html (text/html), и mp3/mp4
// молча не играли ни разу за всю сессию. emitServiceWorker (ниже) — плагин
// СБОРКИ (apply:"build", generateBundle — Vite dev его не зовёт вовсе), так
// что для `vite dev` нужен отдельный путь раздачи. __BUILD_HASH__ здесь
// подставляется буквальной строкой "dev" — service-worker.js's IS_DEV на
// это ориентируется, чтобы выключить precache/cache-first статики (иначе
// сломал бы HMR — кэш отдавал бы старый код после правки файла); files-
// content:range-* остаётся активным что в dev, что в проде.
function devServiceWorkerPlugin() {
    return {
        name: "ugolok:dev-service-worker",
        apply: "serve",
        configureServer(server) {
            server.middlewares.use((req, res, next) => {
                if (req.url !== "/service-worker.js") return next();
                const src = readFileSync(
                    "service-worker.js",
                    "utf8",
                ).replaceAll("__BUILD_HASH__", () => "dev");
                res.setHeader(
                    "Content-Type",
                    "application/javascript; charset=utf-8",
                );
                res.setHeader("Service-Worker-Allowed", "/");
                res.end(src);
            });
        },
    };
}

// SW не должен инлайниться в index.html, но БАНДЛИТЬ define-константы — должен.
// Эмитим его отдельным ассетом, подставляя BUILD_HASH в плейсхолдер.
function emitServiceWorker(buildHash) {
    let outDir = "dist";
    let root = process.cwd();
    const swSource = () =>
        readFileSync("service-worker.js", "utf8")
            // replaceAll(str, fn), не (str, str): при строковой замене движок трактует
            // `$`-паттерны ($&, $$, ...) специально, что портит подстановку.
            .replaceAll("__BUILD_HASH__", () => buildHash)
            .replaceAll("__APP_VERSION__", () => APP_VERSION);
    return {
        name: "ugolok:emit-sw",
        apply: "build",
        configResolved(config) {
            outDir = config.build.outDir;
            root = config.root;
        },
        generateBundle() {
            this.emitFile({
                type: "asset",
                fileName: "service-worker.js",
                source: swSource(),
            });
        },
        // Размер итогового index.html известен только когда сборка записана (singlefile
        // собирает его последним): подставляем в SW, чтобы страница могла показать честный
        // процент скачивания обновления. Нет файла/ошибка — плейсхолдер остаётся, SW читает его как 0
        // и показывает неопределённую полосу, а не выдуманную цифру.
        closeBundle() {
            try {
                const dir = resolve(root, outDir);
                const bytes = statSync(resolve(dir, "index.html")).size;
                const swPath = resolve(dir, "service-worker.js");
                writeFileSync(swPath, readFileSync(swPath, "utf8").replaceAll("__INDEX_BYTES__", () => String(bytes)));
            } catch {
                // best-effort
            }
        },
    };
}

// SEO — справка статическими страницами dist/help/{locale}/{topic}.html и
// sitemap.xml со всеми ними (scripts/help-pages.mjs). Только веб: нативной
// оболочке поисковики не нужны. Адрес сайта — SITE_ORIGIN, по умолчанию прод;
// на test.ugolok.tech канонические адреса тоже ведут на прод, а сам стенд
// закрыт заголовком X-Robots-Tag (deploy/caddy/test.caddy). Ошибка здесь
// валит сборку: пустая или битая справка не должна уехать молча.
function emitHelpPages(target) {
    let outDir = "dist";
    let root = process.cwd();
    return {
        name: "ugolok:help-pages",
        apply: "build",
        configResolved(config) {
            outDir = config.build.outDir;
            root = config.root;
        },
        closeBundle() {
            if (target !== "web") return;
            buildHelpPages({
                srcDir: resolve(root, "src"),
                outDir: resolve(root, outDir),
                origin: process.env.SITE_ORIGIN ?? "https://ugolok.tech",
            });
        },
    };
}

// Э1/§4.2 ТЗ-NATIVE-APPS — режим сборки задаёт __TARGET__ (читает src/platform/
// index.js, чтобы выбрать web/capacitor/tauri-адаптер БЕЗ динамического импорта —
// Rollup вырезает недостижимые ветки статического if по литералу __TARGET__,
// значит и импорт @capacitor/*/@tauri-apps/* из неиспользуемого адаптера
// не попадает в веб-бандл) и каталог вывода. `vite build` без --mode или с
// --mode production/development — обычная веб-сборка, без изменений.
function resolveTarget(mode) {
    if (mode === "capacitor") return "capacitor";
    if (mode === "tauri") return "tauri";
    return "web";
}

// Р6 ТЗ — «config.json упаковывается в нативный бандл рядом с index.html».
// На вебе config.json НЕ входит в сборку вовсе — его кладёт на сервер деплой
// (docs/config.md), рядом с уже собранным index.html конкретного острова.
// Нативная оболочка грузит страницу с capacitor://localhost / tauri://localhost,
// такого сервера рядом нет — файл обязан физически лежать в каталоге вывода.
// Источник на Э1 — заглушка (NATIVE_CONFIG_JSON или deploy/config.example.json):
// реальный prod config.json конкретной нативной сборки — открытый вопрос
// Э3/Э4 (см. PROGRESS.md), не решается в рамках Э1.
function copyNativeConfigJson(target) {
    return {
        name: "ugolok:copy-native-config",
        apply: "build",
        generateBundle() {
            if (target === "web") return;
            const src =
                process.env.NATIVE_CONFIG_JSON ?? "deploy/config.example.json";
            if (!existsSync(src)) {
                this.warn(
                    `[ugolok:copy-native-config] ${src} не найден — config.json не попадёт в ${target}-бандл (Р6 ТЗ не выполнен для этой сборки).`,
                );
                return;
            }
            this.emitFile({
                type: "asset",
                fileName: "config.json",
                source: readFileSync(src, "utf8"),
            });
            // Вшитое подписанное «семя» (TTL ~365 дней, абсолютные зеркала): клиент берёт его на холодном старте
            // без сети. Нет файла — нативная сборка работает на плоском config.json, как раньше.
            const signed =
                process.env.NATIVE_CONFIG_SIGNED_JSON ??
                "deploy/config.native-prod.signed.json";
            if (existsSync(signed)) {
                this.emitFile({
                    type: "asset",
                    fileName: "config.signed.json",
                    source: readFileSync(signed, "utf8"),
                });
            }
        },
    };
}


// NAY-47 — после singlefile H1 оказывается в конце 3,9 МБ HTML. Переносим
// инлайн-модуль и большой CSS сразу после boot-intro (#app), не отказываясь
// от singlefile (нужен SW INDEX_BYTES / Capacitor / деплой).
function seoEarlyIntroPlugin(target) {
    let outDir = "dist";
    let root = process.cwd();
    return {
        name: "ugolok:seo-early-intro",
        apply: "build",
        configResolved(config) {
            outDir = config.build.outDir;
            root = config.root;
        },
        closeBundle() {
            if (target !== "web") return;
            try {
                const indexPath = resolve(root, outDir, "index.html");
                const result = rewriteIndexHtml(indexPath);
                if (!result.ok) {
                    throw new Error(
                        `seo-early-intro: <h1> на байте ${result.h1Offset}, нужен ≤ ${result.maxH1Offset}`,
                    );
                }
            } catch (err) {
                // Пусть сборка падает явно: молча оставить H1 в конце хуже.
                throw err;
            }
        },
    };
}

export default defineConfig(({ command, mode }) => {
    const target = resolveTarget(mode);
    const outDir =
        target === "capacitor"
            ? "dist-capacitor"
            : target === "tauri"
              ? // Э3.1 находка Н10 (E0-REPORT.md) — frontendDist с ".." детерминированно
                // ломает tauri::generate_context!() на Windows (.cargo-artifact-lock,
                // os error 33). Кладём dist-tauri ВНУТРЬ native/desktop/src-tauri —
                // tauri.conf.json's frontendDist остаётся простым "dist-tauri" без
                // единого "..", закладывая это с самого начала Э3, а не постфактум.
                "native/desktop/src-tauri/dist-tauri"
              : "dist";

    return {
        base: "./", // переносимость пары файлов на произвольный путь
        server: {
            // Разовый tuna-туннель для проверки с телефона (пользователь, 2026-08-15).
            // Оба пункта нашлись по факту EOF в тоннеле, не по документации:
            // (1) без host Vite слушал только IPv6 [::1] — tuna целится в 127.0.0.1
            //     (IPv4) буквально, туда никто не отвечал (`nc` -> Connection refused).
            //     "127.0.0.1", не true — не открываем 0.0.0.0/LAN, только то, во что
            //     метит именно tuna.
            // (2) без allowedHosts Vite рвёт соединение на чужом Host-заголовке
            //     (защита от DNS rebinding) — тоже выглядело бы как EOF.
            // Убрать после теста, если туннель больше не нужен.
            host: "127.0.0.1",
            allowedHosts: ["ory3yt-150-241-83-79.ru.tuna.am"],
        },
        plugins: [
            preact({ devToolsEnabled: false }), // обход бага preset×Vite8×zimmerframe
            // Э1/§4.2 — «в нативных режимах не эмитится service-worker.js».
            ...(target === "web" ? [emitServiceWorker(BUILD_HASH)] : []),
            copyNativeConfigJson(target),
            emitHelpPages(target),
            viteSingleFile(),
            seoEarlyIntroPlugin(target),
            emitContentSecurityPolicy(),
            ...(command === "serve"
                ? [
                      devRelayPlugin(),
                      devBlossomPlugin(),
                      devTurnPlugin(),
                      devServiceWorkerPlugin(),
                  ]
                : []),
        ],
        define: {
            __TARGET__: JSON.stringify(target),
            __APP_VERSION__: JSON.stringify(APP_VERSION),
            __BUILD_HASH__: JSON.stringify(BUILD_HASH),
            __BUILD_DEFAULT_RELAYS__: JSON.stringify(buildDefaultRelays()),
            __BUILD_BOOTSTRAP_RELAYS__: JSON.stringify(buildBootstrapRelays()),
            __BUILD_DEFAULT_BLOSSOM_SERVERS__: JSON.stringify(
                buildDefaultBlossomServers(),
            ),
            __BUILD_DEFAULT_ICE_SERVERS__: JSON.stringify(
                buildDefaultIceServers(),
            ),
            __BUILD_ADMIN_PUBKEY__: JSON.stringify(buildAdminPubkey()),
            __BUILD_SITE_URL__: JSON.stringify(buildSiteUrl()),
            __BUILD_CONFIG_KEYS__: JSON.stringify(buildConfigKeys()),
            __BUILD_CONFIG_MIRRORS__: JSON.stringify(buildConfigMirrors(target)),
            __BUILD_CONFIG_AUDIENCE__: JSON.stringify(process.env.BUILD_CONFIG_AUDIENCE || ""),
            __BUILD_CONFIG_MODE__: JSON.stringify(buildConfigMode()),
        },
        build: {
            outDir,
            // Тот же уровень, что порог WebView (src/platform/webview-gate.js):
            // CSS опирается на light-dark() — Chromium 123, Safari 17.5, Firefox 120.
            target: ["chrome123", "firefox120", "safari17.5"],
        },
    };
});
