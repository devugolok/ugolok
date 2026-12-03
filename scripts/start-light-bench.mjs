#!/usr/bin/env node
// Цена «света из угла» на стартовом экране: сколько процессорного времени тратит Chrome за N секунд
// покоя при разных настройках. Запуск: node scripts/start-light-bench.mjs [секунды=20]
// Собирает настоящую сборку (как e2e), открывает стартовый экран в чистом профиле, снимает через CDP
// SystemInfo.getProcessInfo (CPU всех процессов Chrome) и Performance.getMetrics (главный поток).
// Варианты: off — data-start-light="off"; light — свет без пыли; full — свет и пыль; hidden — полный, вкладка скрыта.
// Headless Chrome рисует программно (SwiftShader), поэтому числа — верхняя граница: на видеокарте дешевле.
import { startStack } from "../tests/e2e/stack.mjs";

const SECONDS = Number(process.argv[2] || 20);
const SIZES = [
	{ name: "390x844", width: 390, height: 844, deviceScaleFactor: 2 },
	{ name: "1280x800", width: 1280, height: 800, deviceScaleFactor: 1 },
];
const VARIANTS = {
	off: async (page) => page.evaluate(() => document.documentElement.setAttribute("data-start-light", "off")),
	light: async (page) => page.addStyleTag({ content: ".auth-layout--light{--start-dust:none}" }),
	full: async () => {},
	hidden: async (page) => page.evaluate(() => {
		Object.defineProperty(document, "hidden", { value: true, configurable: true });
		document.dispatchEvent(new Event("visibilitychange"));
	}),
};

const cpuSum = (info) => info.processInfo.reduce((s, p) => s + p.cpuTime, 0);
const metric = (m, n) => m.metrics.find((x) => x.name === n)?.value ?? 0;

const stack = await startStack();
const rows = [];
try {
	for (const size of SIZES) {
		for (const scheme of ["dark", "light"]) {
			for (const [variant, apply] of Object.entries(VARIANTS)) {
				const ctx = await stack.browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: size.deviceScaleFactor, colorScheme: scheme, locale: "ru-RU", reducedMotion: "no-preference" });
				const page = await ctx.newPage();
				await page.goto(stack.baseUrl);
				await page.waitForSelector(".start-tile--main");
				await page.waitForTimeout(2500); // сервис-воркер, первый замер, вход света
				await apply(page);
				await page.waitForTimeout(1500);
				const cdp = await ctx.newCDPSession(page);
				await cdp.send("Performance.enable");
				await page.evaluate(() => {
					window.__frames = 0;
					const tick = () => { window.__frames++; requestAnimationFrame(tick); };
					requestAnimationFrame(tick);
				});
				// SystemInfo — только на browser-сессии
				const browserCdp = await stack.browser.newBrowserCDPSession();
				const info0 = await browserCdp.send("SystemInfo.getProcessInfo");
				const m0 = await cdp.send("Performance.getMetrics");
				const t0 = Date.now();
				await page.waitForTimeout(SECONDS * 1000);
				const wall = (Date.now() - t0) / 1000;
				const info1 = await browserCdp.send("SystemInfo.getProcessInfo");
				const m1 = await cdp.send("Performance.getMetrics");
				const frames = await page.evaluate(() => window.__frames);
				const anims = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length);
				rows.push({
					size: size.name,
					scheme,
					variant,
					cpuPct: Number((((cpuSum(info1) - cpuSum(info0)) / wall) * 100).toFixed(1)),
					mainThreadPct: Number(((((metric(m1, "TaskDuration") - metric(m0, "TaskDuration")) / wall)) * 100).toFixed(2)),
					layouts: metric(m1, "LayoutCount") - metric(m0, "LayoutCount"),
					styleRecalcs: metric(m1, "RecalcStyleCount") - metric(m0, "RecalcStyleCount"),
					fps: Number((frames / wall).toFixed(1)),
					runningAnimations: anims,
				});
				await browserCdp.detach();
				await ctx.close();
			}
		}
	}
} finally {
	await stack.stop();
}
console.log(`окно замера: ${SECONDS} с на вариант; cpuPct — все процессы Chrome (100 = одно ядро)`);
console.table(rows);
