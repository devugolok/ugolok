// Съёмка атласа: все экраны × телефон/десктоп × светлая/тёмная.
// node scripts/css-atlas/shoot.mjs <имя-прогона>   → atlas/runs/<имя>/*.png
// Снимает с КОПИИ профиля А: исходный профиль не меняется, каждый прогон
// стартует с одного состояния (непрочитанное, раскрытое, кэш).
// ATLAS_ONLY=chat,files — снять только экраны, чьё имя содержит подстроку.
// Рядом с картинками — styles/<кадр>.json: вычисленные стили всех видимых
// элементов (светлая тема); styles-diff.mjs сравнивает их поимённо.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { ROOT, BASE, CHROME, launch, enter, creds, profileDir, call, goTo, wait } from "./lib.mjs";

const run = process.argv[2];
if (!run) throw new Error("укажи имя прогона: node scripts/css-atlas/shoot.mjs before");
const OUT = path.join(ROOT, "runs", run);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const seed = JSON.parse(fs.readFileSync(path.join(ROOT, "seed.json"), "utf8"));
const only = process.env.ATLAS_ONLY ? process.env.ATLAS_ONLY.split(",") : null;

const SIZES = [
	{ tag: "390", width: 390, height: 844 },
	{ tag: "1280", width: 1280, height: 860 },
];
const THEMES = ["light", "dark"];

// Меняющееся само по себе (задержки сервисов, время, анимации) закрашивается
// маской — иначе сравнение «до/после» шумит.
const MASK = [".services-status-value", ".endpoint-status", "[class*=endpoint-latency]", ".metric-grid > :first-child .metric__value", ".set-table__value", "time", ".sync-progress-bar", ".diag-trace-badge", ".spinner", "video"];
const STILL = `*,*::before,*::after{caret-color:transparent!important;animation:none!important;transition:none!important}`;

// Ключ элемента — путь из тегов и классов с номером среди соседей. Классы
// текстовых ролей (t-*) в ключ не входят: их добавление не должно делать
// элемент «новым» для сравнения.
const PROPS = ["display", "font-size", "line-height", "font-weight", "font-style", "font-family", "letter-spacing", "text-transform", "color", "background-color", "margin-top", "margin-right", "margin-bottom", "margin-left", "padding-top", "padding-right", "padding-bottom", "padding-left", "border-top-width", "border-top-color", "border-top-left-radius", "border-bottom-right-radius", "width", "height", "row-gap", "column-gap", "opacity", "box-shadow"];
async function styles(page, name) {
	const data = await page.evaluate((props) => {
		const out = {};
		const key = (e) => {
			const parts = [];
			for (let n = e; n && n !== document.body; n = n.parentElement) {
				const cls = [...n.classList].filter((c) => !c.startsWith("t-")).join(".");
				const i = n.parentElement ? [...n.parentElement.children].indexOf(n) : 0;
				parts.unshift(n.tagName.toLowerCase() + (cls ? "." + cls : "") + ":" + i);
			}
			return parts.join(">");
		};
		for (const e of document.querySelectorAll("body *")) {
			if (!e.getClientRects().length || e.closest("svg")) continue;
			const c = getComputedStyle(e);
			out[key(e)] = props.map((p) => c.getPropertyValue(p));
		}
		// Роли: элемент с .t-* должен совпадать с эталоном роли — пустым
		// <span class="t-…"> в body. Расхождение — правило legacy перебило роль.
		const roles = [];
		const ROLE = ["font-size", "line-height", "font-weight", "color", "letter-spacing", "text-transform"];
		for (const e of document.querySelectorAll("[class*='t-']")) {
			const role = [...e.classList].find((c) => /^t-(display|title|body|label|hint|meta|overline)$/.test(c));
			if (!role || !e.getClientRects().length) continue;
			const ref = document.createElement("span");
			ref.className = role;
			document.body.append(ref);
			const a = getComputedStyle(e);
			const b = getComputedStyle(ref);
			const bad = ROLE.filter((p) => a.getPropertyValue(p) !== b.getPropertyValue(p)).map((p) => `${p}: ${a.getPropertyValue(p)} (роль ${b.getPropertyValue(p)})`);
			ref.remove();
			if (bad.length) roles.push(`${key(e).split(">").pop()}  ${bad.join("; ")}`);
		}
		return { out, roles };
	}, PROPS);
	fs.mkdirSync(path.join(OUT, "styles"), { recursive: true });
	fs.writeFileSync(path.join(OUT, "styles", `${name}-${page.viewportSize().width}.json`), JSON.stringify({ props: PROPS, els: data.out, roles: data.roles }));
}

async function shoot(page, name) {
	if (only && !only.some((o) => name.includes(o))) return;
	// Курсор — в угол: подсветка наведения от прошлого нажатия не должна
	// попадать в кадр и в сравнение стилей.
	await page.mouse.move(0, 0);
	await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
	await wait(150);
	await styles(page, name);
	for (const theme of THEMES) {
		await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
		await wait(250);
		const w = page.viewportSize().width;
		await page.screenshot({ path: path.join(OUT, `${name}-${w}-${theme}.png`), mask: MASK.map((s) => page.locator(s)), maskColor: "#ff00ff" });
	}
}

async function still(page) {
	await page.addStyleTag({ content: STILL });
}

// ---- Экраны входа: чистый профиль, без аккаунта ----------------------------
{
	const browser = await chromium.launch({ executablePath: CHROME, headless: true });
	for (const s of SIZES) {
		const ctx = await browser.newContext({ viewport: s, reducedMotion: "reduce", locale: "ru-RU", timezoneId: "Europe/Moscow" });
		const page = await ctx.newPage();
		await page.goto(BASE);
		await page.waitForSelector(".unlock-home");
		await still(page);
		await wait(800);
		await shoot(page, "00-start");
		await page.click(".start-tile--main");
		await page.waitForSelector("#reg-login");
		await wait(500);
		await shoot(page, "01-register");
		await page.goto(BASE);
		await page.waitForSelector(".unlock-home");
		await page.click(".quick-row");
		await wait(1000);
		await still(page);
		await shoot(page, "02-quick-entry");
		await ctx.close();
	}
	await browser.close();
}

// ---- Приложение: копия профиля А -------------------------------------------
const copy = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-"));
fs.cpSync(profileDir("A"), copy, { recursive: true });
for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) fs.rmSync(path.join(copy, f), { force: true });
const { ctx, page } = await launch(copy, SIZES[1]);
await enter(page, creds("A"));
await still(page);

const PLACES = [
	["10-journal", { kind: "journal" }, [["10b-journal-filter", ".jfilter > summary"]]],
	["11-today", { kind: "today" }],
	["12-chats", { kind: "chat" }],
	["13-chat", { kind: "chat", id: seed.pkB }, [["13b-chat-plus", ".composer details.menu > summary"], ["13c-chat-attachments-list", ['.attachment-slices-bar .slice:has-text("Изображения")', '.seg--icons .seg__opt[aria-label="Списком"]'], ['.seg--icons .seg__opt[aria-label="Плиткой"]', '.attachment-slices-bar .slice:has-text("Всё")']]]],
	["14-people", { kind: "people" }, [["14b-people-menu", ".ucard__actions details.menu > summary"], ["14c-people-groups", ".contact-group-line details.menu > summary"], ["14d-contact-card", ".ucard__who", "Escape"]]],
	["15-requests", { kind: "people", section: "requests" }],
	["16-discovery", { kind: "discovery" }],
	["17-channels", { kind: "channels" }],
	["18-channel", "channel"],
	// Плитка: вид переключается только у среза по типу — сначала «Изображения».
	["19-files", { kind: "storage" }, [["19b-files-grid", ['.media-slices .slice:has-text("Изображения")', '.seg--icons .seg__opt[aria-label="Плиткой"]'], ['.seg--icons .seg__opt[aria-label="Списком"]', '.media-slices .slice:has-text("Всё")']]]],
	["20-profile", { kind: "profile" }],
	["21-settings-view", { kind: "settings", tab: "view" }],
	["22-settings-notifications", { kind: "settings", tab: "notifications" }],
	["23-settings-network", { kind: "settings", tab: "network" }],
	["24-settings-storage", { kind: "settings", tab: "storage" }],
	["25-settings-session", { kind: "settings", tab: "session" }],
	["26-security", { kind: "security" }],
	["27-help", { kind: "help" }],
	["28-diagnostics", { kind: "diagnostics" }],
	["29-plans", { kind: "plans" }],
	["30-search", { kind: "search", query: "помидоры" }],
	// Страница записи с комментариями и ответом, общий чат канала (seed.mjs).
	["31-post", seed.postPlace],
	["32-channel-chat", seed.chatPlace],
	// Модерация — из меню-шестерёнки в шапке канала.
	["33-moderation", "moderation"],
];

let channelPlace = null;
for (const s of SIZES) {
	await page.setViewportSize(s);
	for (const [name, p, opens = []] of PLACES) {
		if (only && !only.some((o) => name.includes(o))) continue;
		if (p === "moderation") {
			await goTo(page, { kind: "channel", id: seed.chatPlace.id });
			await wait(1500);
			await page.locator(".screen-head__actions details.menu > summary").first().click();
			await wait(400);
			await page.locator('.menu-pop button:has-text("Модерация")').first().click();
		} else if (p === "channel") {
			if (!channelPlace) {
				await goTo(page, { kind: "channels" });
				await wait(1500);
				await page.locator(`text="${seed.channel}"`).first().click();
				await wait(1500);
				channelPlace = await page.evaluate(async () => JSON.parse(JSON.stringify((await import("/src/ui/signals/place.js")).place.value)));
			}
			await goTo(page, channelPlace);
		} else if (p.kind === "chat" && p.id) {
			await call(page, "/src/ui/signals/place.js", "openChat", p.id);
		} else {
			await goTo(page, p);
		}
		await wait(2000);
		await shoot(page, name);
		// Раскрытые состояния: меню, выпадашки. Закрываем тем же нажатием.
		for (const [openName, sel, closeSel] of opens) {
			if (only && !only.some((o) => openName.includes(o))) continue;
			// Открыть — одним нажатием или цепочкой (селектор или массив).
			const steps = [sel].flat();
			let ok = true;
			for (const st of steps) {
				const el = page.locator(st).first();
				if (!(await el.count())) {
					console.error("  нет", st);
					ok = false;
					break;
				}
				await el.click();
				await wait(500);
			}
			if (!ok) continue;
			await shoot(page, openName);
			// Закрыть тем же нажатием — или своими (переключатель вида: обратно).
			if (closeSel === "Escape") await page.keyboard.press("Escape");
			else for (const st of closeSel ? [closeSel].flat() : steps) await page.locator(st).first().click().catch(() => {});
			await wait(300);
		}
	}
	// Телефон: выдвижное меню.
	if (s.width < 600 && (!only || only.some((o) => "40-drawer".includes(o)))) {
		await goTo(page, { kind: "journal" });
		await wait(800);
		await page.locator(".sidebar-toggle-btn").first().click().catch(() => {});
		await wait(600);
		await shoot(page, "40-drawer");
		await page.keyboard.press("Escape");
		await page.locator(".sidebar-backdrop").first().click({ force: true }).catch(() => {});
		await wait(400);
	}
}
await ctx.close();
fs.rmSync(copy, { recursive: true, force: true });
console.log("снято:", fs.readdirSync(OUT).length, "→", OUT);
