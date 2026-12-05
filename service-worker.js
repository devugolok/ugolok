// __BUILD_HASH__ заменяется в сборке плагином emitServiceWorker (vite.config.js, DoD 1.2).
// В dev (vite.config.js's devServiceWorkerPlugin) подставляется буквальная строка
// "dev" — сигнал IS_DEV ниже: сборка не singlefile (много отдельных модулей),
// precache/cache-first статики здесь бессмысленны и ЛОМАЮТ HMR (кэш отдавал бы
// старый код после правки файла). files-content:range-* — единственное, что
// нужно активным в dev (Этап E, живая проверка пользователя: mp3/mp4 не играли
// в dev именно потому, что SW там не регистрировался вовсе).
const BUILD_HASH = "__BUILD_HASH__";
const IS_DEV = BUILD_HASH === "dev";
const CACHE = `ugolok-cache-v${BUILD_HASH}`; // F-OF-06
const PRECACHE = ["./", "./index.html"]; // singlefile → весь клиент в одном файле

// TZ-diag-trace.md §7 — этот файл не проходит сборку Vite (см. комментарий
// выше), импортировать src/core/diag/call-trace.js сюда нельзя технически, не
// только по правилу DI. Вместо этого — best-effort broadcast двух редких
// (раз в деплой) фактов страницам; страница сама решает, писать их в
// трассировку или нет (isTraceEnabled() там же). НЕ меняет ни skipWaiting(),
// ни clients.claim(), ни порядок caches-операций ниже ни на строку (TZ §0.1) —
// только добавляет уведомление рядом.
function notifyClients(type) {
	self.clients
		.matchAll()
		.then((clients) => clients.forEach((c) => c.postMessage({ type })))
		.catch(() => {});
}

// Версия/сборка этого воркера и размер index.html (подставляются при сборке, vite.config.js ->
// emitServiceWorker). В dev плейсхолдеры остаются как есть: число из них не читается -> 0.
const APP_VERSION = "__APP_VERSION__";
const INDEX_BYTES = Number("__INDEX_BYTES__") || 0;

// Сообщение ВСЕМ страницам (в том числе ещё не управляемым этим воркером: при обновлении страница
// пока под старым воркером). Страница показывает по ним плашку «Скачиваю обновление N%».
function postUpdate(message) {
	self.clients
		.matchAll({ includeUncontrolled: true })
		.then((clients) => clients.forEach((c) => c.postMessage({ ...message, version: APP_VERSION, hash: BUILD_HASH })))
		.catch(() => {});
}

// Один запрос вместо двух (раньше addAll тянул "./" и "./index.html" — это ОДИН и тот же документ,
// ~3 МБ дважды). Тело читаем потоком для прогресса, параллельно кладём в кэш.
// cache:"reload" — мимо HTTP-кэша браузера (там мог лежать старый index.html, см. историю правок).
async function precacheWithProgress(cache) {
	postUpdate({ type: "sw-update:start", total: INDEX_BYTES });
	const response = await fetch(new Request("./index.html", { cache: "reload" }));
	if (!response.ok) throw new Error("precache " + response.status);
	const forProgress = response.clone();
	const forIndex = response.clone();
	const putIndex = cache.put("./index.html", forIndex);
	const putRoot = cache.put("./", response);

	let loaded = 0;
	let lastPostedAt = 0;
	const reader = forProgress.body?.getReader();
	if (reader) {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			loaded += value.length;
			const now = Date.now();
			// не чаще ~6 раз в секунду: странице хватает, шины сообщений не засоряем
			if (now - lastPostedAt >= 160) {
				lastPostedAt = now;
				postUpdate({ type: "sw-update:progress", loaded, total: INDEX_BYTES });
			}
		}
	}
	await Promise.all([putIndex, putRoot]);
	postUpdate({ type: "sw-update:ready", total: INDEX_BYTES });
}

self.addEventListener("install", (e) => {
	self.skipWaiting(); // F-OF-05
	notifyClients("sw-trace:install");
	if (IS_DEV) return;
	e.waitUntil(
		caches
			.open(CACHE)
			.then((c) => precacheWithProgress(c))
			.catch(() => {}),
	);
});

self.addEventListener("activate", (e) => {
	e.waitUntil(
		(async () => {
			const keys = await caches.keys();
			await Promise.all(
				keys
					.filter((k) => k.startsWith("ugolok-cache-") && k !== CACHE)
					.map((k) => caches.delete(k)),
			); // F-OF-06: чистим старые версии
			await self.clients.claim(); // F-OF-05
			notifyClients("sw-trace:activate");
		})(),
	);
});

// === Плеер файлов: перехват Range (этап 53 И4, задача 4.1) ===
// Этот файл НЕ проходит сборку Vite (emitServiceWorker просто копирует текст
// с подстановкой __BUILD_HASH__) — import из node_modules/src здесь не
// резолвится, поэтому крипто/сеть к Blossom НЕ делаются тут самим SW.
// CONTRACTS.md/DESIGN.md, этап 53 И4: SW — тонкий протокольный адаптер,
// расшифрованные байты запрашиваются у СТРАНИЦЫ (той самой вкладки,
// event.clientId — не broadcast, разные вкладки могут иметь разные
// разблокированные аккаунты) через postMessage, ключи/сеть остаются на ней.
const FILES_CONTENT_PREFIX = "/files-content/";
// Секреты вкладок, которые сами прислали files-content:arm. Запрос без
// знакомого ?t= не расшифровывается: иначе чужая страница того же сайта
// читала бы файл, открытый в другой вкладке (пустой clientId на iOS
// и так относит Range к первому окну).
const armedContentTokens = new Set();

// Дубль src/domain/files/sw-timeout.js::safeServedMime — этот файл не импортирует src.
function safeServedMime(mime) {
	const m = String(mime || "").split(";")[0].trim().toLowerCase();
	if (!m) return "application/octet-stream";
	if (
		m === "text/html" ||
		m === "application/xhtml+xml" ||
		m === "image/svg+xml" ||
		m === "text/xml" ||
		m === "application/xml" ||
		m === "application/javascript" ||
		m === "text/javascript" ||
		m === "application/x-javascript" ||
		m.endsWith("+xml") ||
		m.endsWith("/xml")
	) {
		return "application/octet-stream";
	}
	return m;
}
// Держит паритет с src/domain/files/sw-timeout.js (тот же экспорт зеркалит
// player-bridge.js) — этот файл не проходит сборку Vite (emitServiceWorker
// копирует текст как есть), импорт из src сюда не резолвится, значения
// дублируются вручную. Править ВСЕ ТРИ места разом (FILES-FIX-SPEC.md §6.1,
// TZ-FIX-FILES-MEDIA-STATIC.md 5.5, MEDIA-PERF-TZ.md §5.3).
const PLAYER_FIRST_WINDOW_BYTES = 512 * 1024;
// MEDIA-PERF-TZ.md §5.3 — потолок адаптивного окна (растёт при последовательном
// чтении, сбрасывается при разрыве/перемотке): 512К -> 1М -> 2М -> 4М.
const PLAYER_MAX_WINDOW_BYTES = 4 * 1024 * 1024;
// Фиксированные 15 с были неверной единицей: маленький диапазон должен
// падать быстро, большой (открытое окно) имеет право ждать дольше при
// медленном TTFB. Бюджет = пол 15 с + 1 с на каждые 32 КиБ ожидаемых байт.
// Потолок был 60 с — хватало на 512 КБ (~31с по формуле), но НЕ хватает на
// выросшее до 4 МиБ окно (~143с по формуле) на медленной сети (эта
// аудитория) — ложный обрыв (504) именно там, где окно и должно было помочь.
// 150 с покрывает 4 МиБ с запасом, для старых маленьких окон не меняет
// поведение (формула и так даёт значение сильно меньше обоих потолков).
// Дублируется в src/domain/files/sw-timeout.js для юнит-теста чистых
// функций — держать формулы синхронными в обоих местах.
const FILES_CONTENT_TIMEOUT_FLOOR_MS = 15000;
const FILES_CONTENT_TIMEOUT_CEIL_MS = 150000;
function resolveFilesContentTimeoutMs(expectedBytes) {
	const ms = FILES_CONTENT_TIMEOUT_FLOOR_MS + (expectedBytes / 32768) * 1000;
	return Math.min(FILES_CONTENT_TIMEOUT_CEIL_MS, Math.max(FILES_CONTENT_TIMEOUT_FLOOR_MS, ms));
}

// MEDIA-PERF-TZ.md §5.3 / MEDIA-PERF-TZ-4.md §6 — windowState:
// manifestDigest -> {lastEnd, windowBytes, bytesPerSec}. sequential — start
// ровно там, где закончился предыдущий ОТВЕТ по этому же digest. Иначе
// (первый запрос ИЛИ перемотка/разрыв) -> сброс в PLAYER_FIRST_WINDOW_BYTES.
// Если скорость канала уже измерена (bytesPerSec) — окно целится в
// WINDOW_TARGET_SECONDS секунд передачи по этой скорости (не просто
// удваивается вслепую); удвоение остаётся потолком ОДНОГО шага в любом
// случае. Тот же код, что nextAdaptiveWindow в src/domain/files/sw-timeout.js
// — синхронно править оба места.
const windowState = new Map();
function nextAdaptiveWindow(state, start) {
	const sequential = !!state && start === state.lastEnd + 1;
	if (!sequential) return { windowBytes: PLAYER_FIRST_WINDOW_BYTES, sequential: false };

	const doubled = Math.min(state.windowBytes * 2, PLAYER_MAX_WINDOW_BYTES);
	if (!state.bytesPerSec) return { windowBytes: doubled, sequential: true };

	const targetBytes = state.bytesPerSec * WINDOW_TARGET_SECONDS;
	const windowBytes = Math.min(Math.max(Math.min(targetBytes, doubled), PLAYER_FIRST_WINDOW_BYTES), PLAYER_MAX_WINDOW_BYTES);
	return { windowBytes, sequential: true };
}
// MEDIA-PERF-TZ-5.md §4 — вернули 3 (было временно 1 в задаче 1), см.
// src/domain/files/sw-timeout.js для полного обоснования (паритет —
// files-sw-parity.test.js).
const WINDOW_TARGET_SECONDS = 3;
const SPEED_SMOOTHING_ALPHA = 0.3;
function updateObservedSpeed(prevBytesPerSec, bytesTransferred, elapsedMs) {
	if (!(elapsedMs > 0)) return prevBytesPerSec ?? 0;
	const sample = (bytesTransferred / elapsedMs) * 1000;
	if (prevBytesPerSec == null) return sample;
	return SPEED_SMOOTHING_ALPHA * sample + (1 - SPEED_SMOOTHING_ALPHA) * prevBytesPerSec;
}

// MEDIA-PERF-TZ-4.md §5 — детектор простоя. Потолок таймаута (150с) честно
// нужен для медленной, но ЖИВОЙ передачи; побочный эффект — на мёртвом
// Blossom плеер "грузится" почти 2.5 минуты, ровно то ощущение зависания,
// ради которого затевалась вся работа. Второй, НЕЗАВИСИМЫЙ таймер сбрасывается
// на каждый фактически пришедший чанк (progress()) и стреляет через
// STALL_TIMEOUT_MS молчания — не дожидаясь общего потолка. Тот же код, что
// createStallGuard в src/domain/files/sw-timeout.js — синхронно править оба
// места; parity-тест (tests/files-sw-parity.test.js) сверяет константу.
const STALL_TIMEOUT_MS = 12000;
// Дубль src/domain/files/sw-timeout.js::FILES_CONTENT_ARM_WAIT_MS.
// Первый Range обгоняет files-content:arm — без короткого ожидания <video>
// получает 403 и не играет до повторного открытия.
const FILES_CONTENT_ARM_WAIT_MS = 500;

function waitForArmedContentToken(token) {
	if (typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token)) return Promise.resolve(false);
	if (armedContentTokens.has(token)) return Promise.resolve(true);
	return new Promise((resolve) => {
		const started = Date.now();
		const timer = setInterval(() => {
			if (armedContentTokens.has(token)) {
				clearInterval(timer);
				resolve(true);
			} else if (Date.now() - started >= FILES_CONTENT_ARM_WAIT_MS) {
				clearInterval(timer);
				resolve(false);
			}
		}, 20);
	});
}
function createStallGuard(ceilingMs, stallMs, onTimeout) {
	let settled = false;
	// До первого чанка застойный таймер не тикает — иначе мобильный TTFB
	// (getManifest + первый GET на Blossom) регулярно > 12с и плеер получает
	// 504 ещё до старта. «Тишина с самого начала» ловит потолок.
	let stallTimer = null;
	let ceilingTimer = setTimeout(() => fire("ceiling"), ceilingMs);
	function fire(reason) {
		if (settled) return;
		settled = true;
		clearTimeout(stallTimer);
		clearTimeout(ceilingTimer);
		onTimeout(reason);
	}
	return {
		progress() {
			if (settled) return;
			clearTimeout(stallTimer);
			stallTimer = setTimeout(() => fire("stall"), stallMs);
		},
		settle() {
			if (settled) return;
			settled = true;
			clearTimeout(stallTimer);
			clearTimeout(ceilingTimer);
		},
	};
}

const pendingRangeRequests = new Map(); // requestId -> {guard, onOpen, onChunk, onEnd, onError}

// MEDIA-PERF-TZ-5.md §4 — потоковый протокол моста: range-request (SW->страница,
// как раньше) -> range-open (геометрия, ОДИН раз, до первого чанка) ->
// range-chunk×N (по мере готовности) -> range-end | range-error. Заменяет
// старый единственный range-response — ждать полное окно целиком значило
// молчать перед <video> всё это время (живой замер §0 п.3: ровно это и
// вызывало бесконечный цикл переоткрытия Range).
self.addEventListener("message", (e) => {
	const msg = e.data;
	if (!msg) return;
	if (msg.type === "files-content:arm") {
		if (typeof msg.token === "string" && /^[0-9a-f]{32}$/.test(msg.token)) {
			armedContentTokens.add(msg.token);
			while (armedContentTokens.size > 32) {
				const oldest = armedContentTokens.values().next().value;
				armedContentTokens.delete(oldest);
			}
		}
		return;
	}
	const pending = pendingRangeRequests.get(msg.requestId);
	if (!pending) return; // ответ на уже протухший (таймаут) или чужой запрос — игнор
	if (msg.type === "files-content:range-open") {
		pending.onOpen(msg);
	} else if (msg.type === "files-content:range-chunk") {
		pending.onChunk(msg);
	} else if (msg.type === "files-content:range-end") {
		pending.onEnd();
	} else if (msg.type === "files-content:range-error") {
		pending.onError(msg);
	}
});

const FILES_CONTENT_ERROR_STATUS = {
	"unknown-digest": 404,
	"range-out-of-bounds": 416,
	"network-failed": 503,
	tamper: 502,
	"decrypt-failed": 500,
};

// requestId — корреляция КОНКУРЕНТНЫХ запросов одного видео (буферизация +
// перемотка одновременно, DESIGN.md "гонка 1"). Промис разрешается на
// range-open (геометрия известна ДО первого байта — SW может открыть
// ReadableStream/206 сразу, не дожидаясь конца передачи); дальнейшие чанки
// уходят в controller.enqueue() уже ПОСЛЕ того, как Response с этим потоком
// возвращён браузеру — сам fetch-обработчик к этому моменту уже не ждёт.
//
// "Цена, которую принимаем" (§4): отказ ДО open() (unknown-digest/range-out-
// of-bounds) — обычный reject, handleFilesContentFetch вернёт правильный
// статус. Отказ ПОСЛЕ open() (сбой расшифровки чанка посреди окна) —
// controller.error(), статус 206 уже ушёл браузеру, откатить на 500
// невозможно физически (HTTP так не умеет) — поток просто обрывается,
// браузер видит недокачанный Range и переспрашивает сам.
function requestRangeStreamFromClient(clients, manifestDigest, start, end, expectedBytes, prevBytesPerSec, token) {
	const requestId = crypto.randomUUID();
	const requestStartedAt = Date.now();
	return new Promise((resolveOpen, rejectOpen) => {
		let controller = null;
		let opened = false;
		// MEDIA-PERF-TZ-5.md §4 (найдено живой проверкой пользователя) — обвязка
		// моста (player-bridge.js/app.jsx) в редких случаях доставляет протокол
		// ДВАЖДЫ на один и тот же requestId (наблюдалось: два независимых
		// набора open/chunk×N/end для одного окна). Старый однократный
		// range-response был к этому НЕЧУВСТВИТЕЛЕН (второй ответ находил
		// pending уже удалённым и тихо игнорировался) — у ReadableStreamController
		// такой роскоши нет: enqueue() после close()/error() и close() после
		// error() бросают исключение НАРУЖУ (Uncaught TypeError в контексте SW).
		// finished — гейт "первый end()/error() выигрывает, всё после — no-op",
		// без него живой ролик у пользователя молчал (readyState=0) именно
		// из-за такого краша посреди первого же окна.
		let finished = false;
		let bytesReceived = 0;

		function finalizeWindowState() {
			const elapsedMs = Date.now() - requestStartedAt;
			const bytesPerSec = updateObservedSpeed(prevBytesPerSec, bytesReceived, elapsedMs);
			windowState.set(manifestDigest, {
				lastEnd: start + bytesReceived - 1,
				windowBytes: Math.max(PLAYER_FIRST_WINDOW_BYTES, bytesReceived),
				bytesPerSec,
			});
		}

		const guard = createStallGuard(resolveFilesContentTimeoutMs(expectedBytes), STALL_TIMEOUT_MS, (reason) => {
			if (finished) return;
			finished = true;
			pendingRangeRequests.delete(requestId);
			windowState.delete(manifestDigest); // таймаут/простой — не наследовать раздутое окно следующему запросу
			const err = new Error(`files-content: ${reason === "stall" ? "простой" : "таймаут"} ожидания ответа вкладки`);
			if (!opened) rejectOpen(err);
			else {
				try {
					controller?.error(err);
				} catch {}
			}
		});

		pendingRangeRequests.set(requestId, {
			guard,
			onOpen(msg) {
				if (opened) return; // дубль open() — тот же ReadableStream уже отдан браузеру, второй создавать нельзя
				opened = true;
				const stream = new ReadableStream({
					start(c) {
						controller = c;
					},
				});
				resolveOpen({ stream, mime: msg.mime, size: msg.size, totalBytes: msg.totalBytes });
			},
			onChunk(msg) {
				if (finished) return;
				guard.progress(); // MEDIA-PERF-TZ-5.md §4 — сам чанк теперь И ЕСТЬ сигнал прогресса, отдельного пинга больше нет
				bytesReceived += msg.bytes.length;
				try {
					controller?.enqueue(msg.bytes);
				} catch {}
			},
			onEnd() {
				if (finished) return;
				finished = true;
				guard.settle();
				pendingRangeRequests.delete(requestId);
				finalizeWindowState();
				try {
					controller?.close();
				} catch {}
			},
			onError(msg) {
				if (finished) return;
				finished = true;
				guard.settle();
				pendingRangeRequests.delete(requestId);
				windowState.delete(manifestDigest);
				const err = new Error(msg.error || "files-content: ошибка");
				err.code = msg.error;
				if (!opened) rejectOpen(err);
				else {
					try {
						controller?.error(err);
					} catch {}
				}
			},
		});

		for (const client of clients) {
			client.postMessage({ type: "files-content:range-request", requestId, manifestDigest, start, end, token });
		}
	});
}

async function handleFilesContentFetch(e) {
	const url = new URL(e.request.url);
	const manifestDigest = url.pathname.slice(FILES_CONTENT_PREFIX.length);
	const token = url.searchParams.get("t");
	if (!(await waitForArmedContentToken(token))) {
		return new Response(null, { status: 403 });
	}

	// Range header отсутствует у некоторых самых первых запросов <video>/<audio>
	// (до того, как браузер узнал про Accept-Ranges) — нормализуем в "с начала,
	// граница открыта", а не отдаём файл целиком: страница сама разрешит
	// открытый диапазон в manifest.size-1 (player-bridge.js), тот же путь, что
	// честный "bytes=X-" без верхней границы.
	let start = 0;
	let end = null;
	const rangeHeader = e.request.headers.get("Range");
	if (rangeHeader) {
		const m = /bytes=(\d+)-(\d+)?/.exec(rangeHeader);
		if (m) {
			start = Number(m[1]);
			end = m[2] !== undefined && m[2] !== "" ? Number(m[2]) : null;
		}
	}

	// iOS/WebKit: fetch от <video>/<audio> часто приходит с пустым clientId.
	// Спрашиваем все окна: расшифровывает только то, чей секрет совпал.
	// Первое окно списка тут не выбираем — на двух аккаунтах оно чужое.
	let clients = [];
	if (e.clientId) {
		const one = await self.clients.get(e.clientId);
		if (one) clients = [one];
	}
	if (clients.length === 0) {
		clients = await self.clients.matchAll({ type: "window" });
	}
	if (clients.length === 0) {
		return new Response("files-content: нет активной вкладки для этого запроса", { status: 404 });
	}

	// MEDIA-PERF-TZ.md §5.3 — открытый диапазон (end===null): МЫ решаем окно
	// здесь (SW видит все запросы по этому digest первым, до player-bridge.js),
	// растя его при последовательном чтении (§6 — по фактической скорости, не
	// вслепую). Отдаём странице УЖЕ КОНКРЕТНЫЙ end — её собственный фолбэк на
	// PLAYER_FIRST_WINDOW_BYTES (player-bridge.js) остаётся только для прямых
	// вызовов в обход SW (тесты). Явный end от браузера уважаем как есть
	// (решение №6 TZ-FIX-FILES-MEDIA-STATIC.md) — редкий путь, но windowState
	// всё равно обновляем ниже, чтобы следующий ОТКРЫТЫЙ запрос по этому digest
	// продолжал расти от разумной базы.
	const prevWindow = windowState.get(manifestDigest);
	const { windowBytes } = nextAdaptiveWindow(prevWindow, start);
	const resolvedRequestEnd = end !== null ? end : start + windowBytes - 1;
	const expectedBytes = resolvedRequestEnd - start + 1;

	let opened;
	try {
		opened = await requestRangeStreamFromClient(clients, manifestDigest, start, resolvedRequestEnd, expectedBytes, prevWindow?.bytesPerSec, token);
	} catch (err) {
		const status = err.code ? FILES_CONTENT_ERROR_STATUS[err.code] || 500 : 504;
		return new Response(err.message || "files-content: ошибка", { status });
	}

	const resolvedEnd = start + opened.totalBytes - 1;
	return new Response(opened.stream, {
		status: 206,
		headers: {
			"Content-Type": safeServedMime(opened.mime),
			"Content-Range": `bytes ${start}-${resolvedEnd}/${opened.size}`,
			"Content-Length": String(opened.totalBytes),
			"Accept-Ranges": "bytes",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "no-store",
		},
	});
}

const CONFIG_PATH_RE = /(?:^|\/)config(?:\.signed)?\.json$/;

self.addEventListener("fetch", (e) => {
	const req = e.request;
	if (req.method !== "GET") return; // F-OF-04: динамика — network-only
	const url = new URL(req.url);

	if (url.pathname.startsWith(FILES_CONTENT_PREFIX)) {
		e.respondWith(handleFilesContentFetch(e));
		return;
	}

	// SW не кеширует сам себя — иначе застрянет на старой версии.
	if (url.pathname.endsWith("service-worker.js")) return;
	// Конфиг (плоский и подписанный) — только сеть, мимо SW: ни кэша, ни подмены index.html при ошибке
	// (клиент разбирает ответ как JSON и сам решает, что делать с отказом — docs/config.md).
	if (CONFIG_PATH_RE.test(url.pathname)) return;
	// Кросс-origin (Blossom HTTP, relay) — не трогаем, уходит в сеть. WS через fetch вообще не идёт.
	if (url.origin !== self.location.origin) return;
	// dev: не трогать статику вовсе (см. комментарий у BUILD_HASH/IS_DEV) —
	// только files-content:range-* выше, обычный fetch для всего остального.
	if (IS_DEV) return;

	// Статика того же origin — cache-first, офлайн-фолбэк на index.html (A-01).
	e.respondWith(
		caches
			.match(req)
			.then(
				(hit) => hit || fetch(req).catch(() => caches.match("./index.html")),
			),
	);
});
