// Наполнение атласа: два аккаунта (А — снимаемый, Б — собеседник), контакт
// между ними, переписка с картинкой, канал с постами, комментариями и
// общим чатом, файлы. Повторный запуск
// пропускает сделанные шаги (atlas/seed.json).
// node scripts/css-atlas/seed.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, launch, enter, creds, profileDir, call, goTo, wait } from "./lib.mjs";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const STATE = path.join(ROOT, "seed.json");
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
const done = (k, v = true) => {
	state[k] = v;
	fs.writeFileSync(STATE, JSON.stringify(state, null, "\t"));
	console.log("✓", k);
};

const A = await launch(profileDir("A"));
const B = await launch(profileDir("B"));
const pkA = await enter(A.page, creds("A"));
const pkB = await enter(B.page, creds("B"));
if (state.pkA !== pkA || state.pkB !== pkB) {
	done("pkA", pkA);
	done("pkB", pkB);
}
console.log("аккаунты готовы");

async function send(page, text) {
	await page.fill("#chat-message-input", text);
	await page.press("#chat-message-input", "Enter");
	await wait(1200);
}

if (!state.contact) {
	await call(B.page, "/src/ui/signals/contacts.js", "sendContactRequestAction", pkA, "Привет! Это Борис, давай дружить.");
	let ok = false;
	for (let i = 0; i < 20 && !ok; i++) {
		await wait(1500);
		ok = await call(A.page, "/src/ui/signals/contacts.js", "acceptContactRequestAction", pkB).then(
			() => true,
			() => false,
		);
	}
	if (!ok) throw new Error("заявка не дошла до А");
	await wait(4000);
	done("contact");
}

if (!state.chat) {
	await call(A.page, "/src/ui/signals/place.js", "openChat", pkB);
	await call(B.page, "/src/ui/signals/place.js", "openChat", pkA);
	await A.page.waitForSelector("#chat-message-input");
	await B.page.waitForSelector("#chat-message-input");
	await send(A.page, "Привет, Борис! Рада тебя видеть здесь.");
	await send(B.page, "Привет! Тоже рад 🙂 Как дела?");
	await send(A.page, "Отлично. Вот фото с прогулки, смотри какое небо было вчера вечером — давно такого не видела.");
	await A.page.setInputFiles(".composer input[type=file]", path.join(FIX, "landscape.png"));
	await wait(1500);
	await A.page.press("#chat-message-input", "Enter");
	await wait(6000);
	await send(B.page, "Красота!");
	await send(B.page, "Длинное сообщение, чтобы проверить перенос строк: в пузыре текст должен переноситься аккуратно и не вылезать за край, даже если слова длинные, например «достопримечательность» или «человеконенавистничество».");
	await send(A.page, "👍");
	await wait(3000);
	done("chat");
}

// Аудио с обложкой в теге и короткое видео — для просмотрщика и мини-плеера.
if (!state.chatMedia) {
	await call(A.page, "/src/ui/signals/place.js", "openChat", pkB);
	await A.page.waitForSelector("#chat-message-input");
	for (const f of ["song.mp3", "clip.mp4"]) {
		await A.page.setInputFiles(".composer input[type=file]", path.join(FIX, f));
		await wait(2500);
		await A.page.press("#chat-message-input", "Enter");
		await wait(8000);
	}
	done("chatMedia");
}

if (!state.channel) {
	const name = "Кружок садоводов";
	await goTo(A.page, { kind: "channels" });
	await wait(1200);
	await A.page.locator('button:visible:has-text("Создать канал")').first().click();
	await wait(600);
	await A.page.locator(".channel-form input[id$=-name]").first().fill(name);
	await A.page.locator(".channel-form button[type=submit]").first().click();
	await wait(2500);
	await A.page.locator(`text="${name}"`).first().click();
	await wait(2000);
	const posts = [
		{ text: "Добро пожаловать в кружок! Здесь делимся урожаем, советами и фотографиями." },
		{ text: "Первые помидоры этого сезона.", file: "portrait.png" },
		{ text: "План на выходные: прополка, полив, подвязать огурцы. Кто со мной?" },
	];
	for (const p of posts) {
		await A.page.locator('button:visible:has-text("Написать пост")').first().click();
		await wait(700);
		if (p.file) {
			await A.page.setInputFiles(".composer-card input[type=file]", path.join(FIX, p.file));
			await wait(800);
		}
		await A.page.locator(".composer-card .ProseMirror, .composer-card textarea").first().click();
		await A.page.keyboard.type(p.text);
		await A.page.locator(".composer-card button[type=submit]").first().click();
		await wait(4500);
	}
	done("channel", name);
}

// Комментарии под записью: свой комментарий и ответ на него (ветка).
// Канал закрытый — комментирует владелец; пузыри чужих сообщений атлас
// и так снимает в переписке.
const placeNow = (page) => page.evaluate(async () => JSON.parse(JSON.stringify((await import("/src/ui/signals/place.js")).place.value)));
async function openChannel() {
	await goTo(A.page, { kind: "channels" });
	await wait(1200);
	await A.page.locator(`text="${state.channel}"`).first().click();
	await wait(2000);
}
async function submitComposer(scope, text) {
	const input = A.page.locator(`${scope} .composer__input`).first();
	await input.click();
	await input.fill(text);
	await A.page.locator(`${scope} .composer__send`).first().click();
	await wait(5000); // поле перемонтируется после отправки — ждать, а не жать дальше

}
if (!state.comments) {
	await openChannel();
	await A.page.locator('.feed-item:has-text("План на выходные")').first().click();
	await wait(2500);
	await submitComposer('form[aria-label="Новый комментарий"]', "Я приду к десяти, захвачу секатор и перчатки.");
	await A.page.waitForSelector('.cmt__reply', { state: "attached" });
	await A.page.locator('.cmt__reply').first().click({ force: true });
	await wait(800);
	await submitComposer(".cmt-reply-form", "Отлично! Огурцы как раз пора подвязывать — пока не перерос.");
	done("postPlace", await placeNow(A.page));
	done("comments");
}

// Общий чат канала: два сообщения владельца.
if (!state.channelChat) {
	await openChannel();
	await A.page.locator('.tab:has-text("Общий чат канала")').first().click();
	await wait(1500);
	await submitComposer(".channel-chat, .content-section", "Всем привет! Здесь обсуждаем всё, что не тянет на отдельную запись.");
	await submitComposer(".channel-chat, .content-section", "Кто знает, чем подкормить рассаду в июне?");
	done("chatPlace", await placeNow(A.page));
	done("channelChat");
}

if (!state.files) {
	await goTo(A.page, { kind: "storage" });
	await wait(2000);
	await A.page.setInputFiles(".main-content input[type=file]", [path.join(FIX, "landscape.png"), path.join(FIX, "portrait.png"), path.join(FIX, "notes.txt")]);
	await wait(8000);
	done("files");
}

// Песня с обложкой в тег — обложка-миниатюра в «Файлах» (списком и плиткой).
if (!state.filesMedia) {
	await goTo(A.page, { kind: "storage" });
	await wait(2000);
	await A.page.setInputFiles(".main-content input[type=file]", [path.join(FIX, "song.mp3")]);
	await wait(8000);
	done("filesMedia");
}

await A.ctx.close();
await B.ctx.close();
console.log("наполнение готово");
