// Ручной прогон стенда в настоящем Chrome: правила прокрутки и цифры кадра.
// npm test его не запускает — нужен отдельный vite.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chromium } from "playwright";
import assert from "node:assert/strict";

function chromePath() {
	if (process.env.E2E_CHROME) return process.env.E2E_CHROME;
	for (const p of ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"]) {
		if (existsSync(p)) return p;
	}
	return undefined;
}

function waitForVite(child) {
	return new Promise((resolve, reject) => {
		let log = "";
		const timer = setTimeout(() => reject(new Error(log || "vite не поднялся")), 40_000);
		const on = (chunk) => {
			log += chunk.toString();
			if (/Local:|ready in|4179/.test(log)) {
				clearTimeout(timer);
				resolve(log);
			}
		};
		child.stdout.on("data", on);
		child.stderr.on("data", on);
		child.on("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`vite вышел ${code}: ${log}`));
		});
	});
}

async function distance(page) {
	return page.locator(".content-wrapper").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
}

// Присвоение scrollTop из скрипта не всегда шлёт scroll, а хук узнаёт
// «человек ушёл с низа» только из этого события — как при колесе и пальце.
async function userScroll(page, top) {
	return page.evaluate((value) => {
		const el = document.querySelector(".content-wrapper");
		el.scrollTop = value;
		el.dispatchEvent(new Event("scroll"));
		return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
	}, top);
}

async function open(page, query, timeout = 30_000) {
	await page.goto(`http://127.0.0.1:4179/tests/fixtures/chat-scroll.html?${query}`, { waitUntil: "load", timeout });
	await page.waitForFunction(() => window.__ready === true, null, { timeout });
	await page.waitForTimeout(50);
}

async function frameSample(page) {
	return page.evaluate(async () => {
		const el = document.querySelector(".content-wrapper");
		const deltas = [];
		let last = performance.now();
		const end = last + 500;
		let step = 0;
		const startTop = el.scrollTop;
		await new Promise((resolve) => {
			function tick(t) {
				deltas.push(t - last);
				last = t;
				step += 1;
				el.scrollTop = Math.max(0, startTop - step * 120);
				if (t < end) requestAnimationFrame(tick);
				else resolve();
			}
			requestAnimationFrame(tick);
		});
		const body = deltas.slice(1).sort((a, b) => a - b);
		const pick = (q) => (body.length ? Math.round(body[Math.min(body.length - 1, Math.floor(q * (body.length - 1)))] * 10) / 10 : null);
		return {
			dom: document.querySelectorAll(".message-list [data-msg-id]").length,
			logical: window.__count || 0,
			paintMs: window.__paintMs,
			heap: performance.memory ? performance.memory.usedJSHeapSize : null,
			longTasks: (window.__longTasks || []).slice(),
			frames: body.length,
			p50: pick(0.5),
			p95: pick(0.95),
			max: pick(1),
		};
	});
}

const vite = spawn("npx", ["vite", "--config", "tests/fixtures/chat-scroll-vite.config.js"], {
	stdio: ["ignore", "pipe", "pipe"],
});
const report = { viewports: {}, real: {} };
try {
	await waitForVite(vite);
	const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
	const page = await browser.newPage();
	page.setDefaultTimeout(120_000);
	page.setDefaultNavigationTimeout(120_000);
	page.on("pageerror", (err) => {
		console.error("PAGE", err.message);
	});

	async function rules(name, viewport) {
		await page.setViewportSize(viewport);
		await open(page, "n=100&media=1");
		const opened = await distance(page);
		assert.ok(opened < 2, `${name}: открытие не у низа (${opened})`);
		const dom = await page.locator(".message-list [data-msg-id]").count();
		const logical = await page.evaluate(() => window.__count);
		assert.equal(logical, 100);
		assert.ok(dom < logical, `${name}: в DOM вся история (${dom})`);
		assert.ok(dom >= 8, `${name}: в кадре слишком мало пузырей (${dom})`);
		const lastSeen = await page.evaluate(() => {
			const host = document.querySelector(".content-wrapper").getBoundingClientRect();
			const node = document.querySelector("[data-msg-id='m100']");
			if (!node) return false;
			const box = node.getBoundingClientRect();
			return box.bottom > host.top + 1 && box.top < host.bottom - 1;
		});
		assert.ok(lastSeen, `${name}: последнее сообщение не в кадре`);

		await page.evaluate(() => window.__chat.append(4));
		await page.waitForTimeout(50);
		const stuck = await distance(page);
		assert.ok(stuck < 2, `${name}: новое у низа уехало (${stuck})`);
		assert.equal(await page.locator(".chat-jump").count(), 0);

		const away = await userScroll(page, 0);
		await page.evaluate(() => window.__chat.append(3));
		await page.waitForTimeout(50);
		const held = await page.locator(".content-wrapper").evaluate((el) => el.scrollTop);
		assert.ok(held < 30, `${name}: чтение истории утянуло вниз (${held}), метрики ${JSON.stringify(away)}`);
		assert.equal(await page.locator(".chat-jump").innerText(), "3 новых");

		await page.locator(".chat-jump").click();
		await page.waitForTimeout(30);
		const jumped = await distance(page);
		assert.ok(jumped < 2, `${name}: кнопка не дошла до низа (${jumped})`);
		assert.equal(await page.locator(".chat-jump").count(), 0);

		await userScroll(page, 0);
		await page.evaluate(() => window.__chat.append(2));
		await page.waitForTimeout(30);
		await page.evaluate(() => {
			const el = document.querySelector(".content-wrapper");
			el.scrollTop = el.scrollHeight;
			el.dispatchEvent(new Event("scroll"));
		});
		await page.waitForTimeout(30);
		assert.equal(await page.locator(".chat-jump").count(), 0, `${name}: свой возврат к низу не сбросил счётчик`);

		await userScroll(page, 1500);
		await page.locator(".content-wrapper").hover();
		await page.mouse.wheel(0, -400);
		await page.waitForTimeout(400);
		const afterNativeWheel = await page.locator(".content-wrapper").evaluate((el) => el.scrollTop);
		assert.ok(afterNativeWheel < 1400, `${name}: колесо не сдвинуло ленту (${afterNativeWheel})`);
		await page.evaluate(() => window.__chat.append(1));
		await page.waitForTimeout(50);
		const afterWheel = await page.locator(".content-wrapper").evaluate((el) => el.scrollTop);
		assert.ok(Math.abs(afterWheel - afterNativeWheel) < 4, `${name}: после колеса новое утянуло вниз (${afterNativeWheel} -> ${afterWheel})`);
		report.wheel = report.wheel || {};
		report.wheel[name] = { from: 1500, afterNativeWheel, afterAppend: afterWheel };

		const pin = await page.evaluate(() => {
			const el = document.querySelector(".content-wrapper");
			el.scrollTop = 700;
			el.dispatchEvent(new Event("scroll"));
			const edge = el.getBoundingClientRect().top + 8;
			const node = [...el.querySelectorAll("[data-msg-id]")].find((item) => item.getBoundingClientRect().bottom > edge);
			return { id: node.getAttribute("data-msg-id"), top: node.getBoundingClientRect().top };
		});
		await page.evaluate(() => window.__chat.prepend(40));
		await page.waitForTimeout(80);
		const pinAfter = await page.evaluate((id) => {
			const node = document.querySelector(`[data-msg-id="${id}"]`);
			const el = document.querySelector(".content-wrapper");
			return {
				top: node ? node.getBoundingClientRect().top : null,
				slice: window.__slice,
				scrollTop: el.scrollTop,
				scrollHeight: el.scrollHeight,
				clientHeight: el.clientHeight,
			};
		}, pin.id);
		assert.ok(pinAfter.top != null && Math.abs(pinAfter.top - pin.top) < 4, `${name}: якорь подгрузки уехал ${pin.top} -> ${JSON.stringify(pinAfter)}`);

		await userScroll(page, 400);
		await page.waitForTimeout(30);
		await page.evaluate(() => window.__chat.sendOwn());
		await page.waitForTimeout(50);
		const own = await distance(page);
		assert.ok(own < 2, `${name}: своё сообщение не вернуло вниз (${own})`);

		await page.evaluate(() => {
			const el = document.querySelector(".content-wrapper");
			el.scrollTop = 500;
			el.dispatchEvent(new Event("scroll"));
		});
		await page.waitForTimeout(50);
		const keyboardPin = await page.evaluate(() => {
			const el = document.querySelector(".content-wrapper");
			const host = el.getBoundingClientRect();
			const node = [...el.querySelectorAll("[data-msg-id]")].find((item) => {
				const box = item.getBoundingClientRect();
				return box.bottom > host.top + 8 && box.top < host.bottom;
			});
			if (!node) return null;
			return {
				id: node.getAttribute("data-msg-id"),
				top: node.getBoundingClientRect().top,
				gap: el.scrollHeight - el.scrollTop - el.clientHeight,
			};
		});
		assert.ok(keyboardPin, `${name}: после ухода от низа в кадре нет пузыря`);
		await page.evaluate(() => window.__setComposer(280));
		await page.waitForTimeout(80);
		const keyboardAfter = await page.evaluate((id) => {
			const el = document.querySelector(".content-wrapper");
			const node = document.querySelector(`[data-msg-id="${id}"]`);
			return {
				top: node ? node.getBoundingClientRect().top : null,
				gap: el.scrollHeight - el.scrollTop - el.clientHeight,
				slice: window.__slice,
				ids: [...document.querySelectorAll("[data-msg-id]")].slice(0, 6).map((item) => item.getAttribute("data-msg-id")),
			};
		}, keyboardPin.id);
		assert.ok(keyboardAfter.gap > 80, `${name}: клавиатура утянула читающего вниз ${JSON.stringify(keyboardPin)} -> ${JSON.stringify(keyboardAfter)}`);
		assert.ok(keyboardAfter.top != null && Math.abs(keyboardAfter.top - keyboardPin.top) < 4, `${name}: якорь при клавиатуре ${keyboardPin.top} -> ${JSON.stringify(keyboardAfter)}`);

		await page.evaluate(() => {
			const el = document.querySelector(".content-wrapper");
			el.scrollTop = el.scrollHeight;
			el.dispatchEvent(new Event("scroll"));
		});
		await page.waitForTimeout(30);
		await page.evaluate(() => window.__setComposer(0));
		await page.waitForTimeout(50);
		const back = await distance(page);
		assert.ok(back < 2, `${name}: у низа клавиатура не удержала низ (${back})`);

		await page.evaluate(() => {
			const el = document.querySelector(".content-wrapper");
			el.scrollTop = 600;
			el.dispatchEvent(new Event("scroll"));
		});
		await page.waitForTimeout(50);
		const growPin = await page.evaluate(() => {
			const el = document.querySelector(".content-wrapper");
			const host = el.getBoundingClientRect();
			const node = [...el.querySelectorAll("[data-msg-id]")].find((item) => {
				const box = item.getBoundingClientRect();
				return box.bottom > host.top + 8 && box.top < host.bottom;
			});
			if (!node) return null;
			return { id: node.getAttribute("data-msg-id"), top: node.getBoundingClientRect().top };
		});
		assert.ok(growPin, `${name}: перед ростом картинки в кадре нет пузыря`);
		await page.evaluate(() => window.__chat.grow("m2", 220));
		await page.waitForTimeout(80);
		const growAfter = await page.evaluate((id) => document.querySelector(`[data-msg-id="${id}"]`).getBoundingClientRect().top, growPin.id);
		assert.ok(Math.abs(growAfter - growPin.top) < 4, `${name}: рост картинки сдвинул якорь ${growPin.top} -> ${growAfter}`);

		await page.evaluate(() => window.__chatSwitch());
		await page.waitForFunction(() => window.__ready === true && document.querySelector("[data-msg-id='m10000']"), null, { timeout: 8_000 });
		await page.waitForTimeout(50);
		const switched = await distance(page);
		assert.ok(switched < 2, `${name}: чужой чат не открылся снизу (${switched})`);
		const oldGone = await page.locator("[data-msg-id='m1']").count();
		assert.equal(oldGone, 0);

		report.viewports[name] = { opened, stuck, held, pinDelta: Math.round((pinAfter.top - pin.top) * 10) / 10, keyboardGap: Math.round(keyboardAfter.gap), growDelta: Math.round((growAfter - growPin.top) * 10) / 10, switched, dom };
		console.log(`PHASE rules ${name} ${JSON.stringify(report.viewports[name])}`);
	}

	await rules("desktop", { width: 1280, height: 900 });
	await rules("mobile", { width: 390, height: 844 });

	await page.emulateMedia({ reducedMotion: "reduce" });
	await open(page, "n=20");
	assert.equal(await page.evaluate(() => window.__scrollJumpBehavior()), "auto");
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await open(page, "n=20");
	assert.equal(await page.evaluate(() => window.__scrollJumpBehavior()), "smooth");
	console.log("PHASE motion ok");

	async function sampleCase(label, query, timeout) {
		await page.setViewportSize({ width: 1280, height: 900 });
		const started = Date.now();
		try {
			await open(page, query, timeout);
			const loadMs = Date.now() - started;
			const sample = await frameSample(page);
			report.real[label] = { loadMs, ...sample };
		} catch (err) {
			report.real[label] = { error: String(err.message || err).slice(0, 240), elapsedMs: Date.now() - started };
		}
		console.log(`PHASE sample ${label} ${JSON.stringify(report.real[label])}`);
	}

	await sampleCase("plain-100", "n=100&real=0", 30_000);
	await sampleCase("bubble-100", "n=100&real=1", 30_000);

	// Как в чате: сначала окно, потом пачки старых. Не один монтаж на 3000.
	await page.setViewportSize({ width: 1280, height: 900 });
	const pageStarted = Date.now();
	try {
		await open(page, "n=100&real=1", 30_000);
		const steps = [{ dom: 100, ...(await frameSample(page)), atMs: Date.now() - pageStarted }];
		for (const extra of [100, 200, 400, 800, 1400]) {
			const t0 = Date.now();
			const before = await page.evaluate(() => window.__count);
			await page.evaluate((n) => window.__chat.prepend(n), extra);
			await page.waitForFunction((n) => window.__count >= n, before + extra, { timeout: 60_000 });
			const sample = await frameSample(page);
			steps.push({ prependMs: Date.now() - t0, ...sample, atMs: Date.now() - pageStarted });
			console.log(`PHASE page ${sample.dom} ${JSON.stringify(steps[steps.length - 1])}`);
		}
		report.paging = steps;
	} catch (err) {
		report.paging = { error: String(err.message || err).slice(0, 240), elapsedMs: Date.now() - pageStarted };
		console.log(`PHASE page error ${JSON.stringify(report.paging)}`);
	}

	await sampleCase("plain-3000", "n=3000&real=0", 60_000);
	await sampleCase("bubble-3000", "n=3000&real=1", 90_000);

	console.log(`REPORT ${JSON.stringify(report)}`);
	await browser.close();
} finally {
	vite.kill("SIGTERM");
}
