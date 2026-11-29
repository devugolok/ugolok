// Вычисленные стили элемента на экране приложения (профиль атласа А).
// node scripts/css-atlas/inspect.mjs '<place JSON>' '<селектор>' [свойства через запятую] [ширина]
// пример: node scripts/css-atlas/inspect.mjs '{"kind":"help"}' .help-topic-btn padding,height 390
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launch, enter, creds, profileDir, goTo, wait } from "./lib.mjs";

const [placeJson, sel, propList = "display,padding,margin,font-size,line-height,font-weight,height,width", w = "1280"] = process.argv.slice(2);
const copy = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-"));
fs.cpSync(profileDir("A"), copy, { recursive: true });
for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) fs.rmSync(path.join(copy, f), { force: true });
const { ctx, page } = await launch(copy, { width: +w, height: +w < 600 ? 844 : 860 });
await enter(page, creds("A"));
await goTo(page, JSON.parse(placeJson));
await wait(1800);
console.log(
	await page.evaluate(
		([s, props]) =>
			[...document.querySelectorAll(s)].slice(0, 6).map((e) => {
				const c = getComputedStyle(e);
				const r = e.getBoundingClientRect();
				return `${e.tagName.toLowerCase()}.${[...e.classList].join(".")} [${Math.round(r.width)}×${Math.round(r.height)}] ` + props.map((p) => `${p}=${p === "height" ? Math.round(r.height) + "px" : p === "width" ? Math.round(r.width) + "px" : c.getPropertyValue(p)}`).join(" ");
			}).join("\n") || "не найдено",
		[sel, propList.split(",")],
	),
);
await ctx.close();
fs.rmSync(copy, { recursive: true, force: true });
