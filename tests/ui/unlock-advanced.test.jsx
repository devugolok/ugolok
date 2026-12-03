// Стартовый экран: две плитки и оба пути. «У меня уже есть аккаунт» — 12 слов (оттуда же «Войти по
// ключу»), затем логин и пароль этого устройства. «Я здесь впервые» — логин и пароль, 12 слов на
// сохранение, проверка трёх слов. Проверяется то, что видит человек: шаги, сообщения об ошибках и то,
// с каким аккаунтом человек попадает в приложение. Ключи — проверочный набор NIP-06.
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/preact";
import { act } from "preact/test-utils";
import { npubEncode } from "nostr-tools/nip19";

const entered = [];
const stored = [];
vi.mock("../../src/ui/screens/unlock/enter-app.js", () => ({ enterApp: vi.fn(async (...a) => { entered.push(a); }) }));
// Хранилище ключей подменено: тест не должен оставлять аккаунт, из-за которого следующий тест
// увидел бы не «Я здесь впервые», а «С возвращением».
vi.mock("../../src/core/crypto/keystore.js", async (importOriginal) => ({
	...(await importOriginal()),
	listAccounts: async () => [],
	encryptAndStore: vi.fn(async (...a) => { stored.push(a); }),
}));

const { default: Unlock } = await import("../../src/ui/screens/unlock/index.jsx");
const { t } = await import("../../src/ui/signals/i18n.js");

const PHRASE = "leader monkey parrot ring guide accident before fence cannon height naive bean";
const PRIV_HEX = "7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a";
const NPUB = "npub1zutzeysacnf9rru6zqwmxd54mud0k44tst6l70ja5mhv8jjumytsd2x7nu";
const SOME_NPUB = "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6";

beforeEach(() => {
	entered.length = 0;
	stored.length = 0;
});

async function start() {
	render(<Unlock />);
	await screen.findByText(t("unlock.start.firstTitle"));
}

const click = (el) => act(async () => fireEvent.click(el));
const type = (el, value) => act(() => fireEvent.input(el, { target: { value } }));
const heading = (key) => screen.getByRole("heading", { level: 1, name: t(key) });
const alertText = () => screen.getByRole("alert").textContent;
const enteredNpub = () => npubEncode(entered[0][0]);

async function fillDevice(login, password, repeat = password) {
	heading("unlock.start.device.title");
	await type(screen.getByLabelText(t("unlock.advancedPassword.loginLabel")), login);
	await type(screen.getByLabelText(t("unlock.main.registerBox.passwordLabel")), password);
	await type(screen.getByLabelText(t("unlock.advancedPassword.passwordConfirmLabel")), repeat);
	await click(screen.getByRole("button", { name: t("unlock.start.device.submit") }));
}

async function fillCreate(login, password, repeat = password) {
	heading("unlock.start.create.title");
	await type(screen.getByLabelText(t("unlock.main.registerBox.loginLabel")), login);
	await type(screen.getByLabelText(t("unlock.main.registerBox.passwordLabel")), password);
	await type(screen.getByLabelText(t("unlock.advancedPassword.passwordConfirmLabel")), repeat);
	await click(screen.getByRole("button", { name: t("unlock.main.create.continue") }));
}

describe("стартовый экран: две плитки", () => {
	test("главная: заголовок, две плитки, ссылка «Быстрая связь» и подвал; блока «Для опытных» нет", async () => {
		await start();
		expect(heading("unlock.main.hero.title")).toBeTruthy();
		expect(screen.getByText(t("unlock.main.hero.lead"))).toBeTruthy();
		expect(screen.getByRole("button", { name: new RegExp(t("unlock.start.firstTitle")) })).toBeTruthy();
		expect(screen.getByRole("button", { name: new RegExp(t("unlock.start.haveTitle")) })).toBeTruthy();
		expect(screen.getByRole("button", { name: t("unlock.start.quickLink") })).toBeTruthy();
		expect(screen.getByText(t("unlock.main.footer.tagline", { appName: t("app.name") }))).toBeTruthy();
		expect(document.querySelector("details")).toBeNull();
		expect(document.querySelector("footer.site-footer")).toBeTruthy();
	});
});

describe("«У меня уже есть аккаунт»", () => {
	test("12 слов: неверная фраза — ошибка; верная → логин и пароль (с проверками) → вход с ключом этой фразы", async () => {
		await start();
		await click(screen.getByRole("button", { name: new RegExp(t("unlock.start.haveTitle")) }));
		heading("unlock.start.restore.title");
		const field = screen.getByLabelText(t("unlock.start.restore.label"));

		await type(field, "leader monkey parrot ring guide accident before fence cannon height naive naive");
		await click(screen.getByRole("button", { name: t("common.continue") }));
		expect(alertText()).toBe(t("unlock.importMnemonic.invalidError"));

		await type(field, `  ${PHRASE}  `);
		await click(screen.getByRole("button", { name: t("common.continue") }));
		await screen.findByRole("heading", { level: 1, name: t("unlock.start.device.title") });

		await fillDevice("  ", "long enough pw");
		expect(alertText()).toBe(t("unlock.main.registerBox.loginRequiredError"));
		await fillDevice("phrase-user", "short");
		expect(alertText()).toBe(t("unlock.main.registerBox.passwordTooShortError", { min: 8 }));
		await fillDevice("phrase-user", "long enough pw", "long enough pw!");
		expect(alertText()).toBe(t("unlock.main.registerBox.passwordMismatchError"));
		expect(entered).toHaveLength(0);

		await fillDevice("phrase-user", "long enough pw");
		await vi.waitFor(() => expect(entered).toHaveLength(1));
		expect(enteredNpub()).toBe(NPUB);
		expect(entered[0][1]).toBe("phrase-user");
		expect(stored[0].slice(1, 4)).toEqual(["long enough pw", entered[0][0], { login: "phrase-user" }]);
		expect(stored[0][4]).toBe(PHRASE);
	});

	test("«Войти по ключу» внутри шага: npub вместо nsec — «это не закрытый ключ», мусор — ошибка разбора, hex — дальше", async () => {
		await start();
		await click(screen.getByRole("button", { name: new RegExp(t("unlock.start.haveTitle")) }));
		await click(screen.getByRole("button", { name: t("unlock.start.restore.keyLink") }));
		heading("unlock.importKey.title");
		const field = screen.getByLabelText(t("unlock.importKey.label"));
		const next = () => click(screen.getByRole("button", { name: t("common.continue") }));

		await type(field, SOME_NPUB);
		await next();
		expect(alertText()).toBe(t("unlock.importKey.wrongTypeError", { type: "npub" }));

		await type(field, "definitely not a key");
		await next();
		expect(alertText()).toMatch(/^Couldn't parse the key: /);

		await type(field, PRIV_HEX.toUpperCase());
		await next();
		heading("unlock.start.device.title");
		expect(screen.queryByRole("alert")).toBeNull();
		await fillDevice("key-user", "long enough pw");
		await vi.waitFor(() => expect(entered).toHaveLength(1));
		expect(enteredNpub()).toBe(NPUB);
	});

	test("«Назад»: с ключа — на 12 слов, оттуда — на главную", async () => {
		await start();
		await click(screen.getByRole("button", { name: new RegExp(t("unlock.start.haveTitle")) }));
		await click(screen.getByRole("button", { name: t("unlock.start.restore.keyLink") }));
		await click(screen.getByRole("button", { name: t("common.back") }));
		heading("unlock.start.restore.title");
		await click(screen.getByRole("button", { name: t("common.back") }));
		expect(heading("unlock.main.hero.title")).toBeTruthy();
	});
});

describe("«Я здесь впервые»", () => {
	test("логин и пароль → 12 слов → проверка трёх слов: неверно — ошибка, «Показать слова» — те же слова, верно — вход", async () => {
		await start();
		await click(screen.getByRole("button", { name: new RegExp(t("unlock.start.firstTitle")) }));

		await fillCreate("  ", "long enough pw");
		expect(alertText()).toBe(t("unlock.main.registerBox.loginRequiredError"));
		await fillCreate("newbie", "short");
		expect(alertText()).toBe(t("unlock.main.registerBox.passwordTooShortError", { min: 8 }));
		await fillCreate("newbie", "long enough pw", "long enough pw!");
		expect(alertText()).toBe(t("unlock.main.registerBox.passwordMismatchError"));
		await fillCreate("newbie", "long enough pw");

		heading("unlock.start.phrase.title");
		const words = screen.getAllByRole("listitem").filter((li) => !li.closest("ol.steps")).map((li) => li.textContent);
		expect(words).toHaveLength(12);
		await click(screen.getByRole("button", { name: t("unlock.start.phrase.saved") }));

		heading("unlock.start.check.title");
		const inputs = () => [0, 1, 2].map((i) => document.getElementById(`check-word-${i}`));
		const positions = inputs().map((el) => Number(/\d+/.exec(document.querySelector(`label[for="${el.id}"]`).textContent)[0]));
		expect(new Set(positions).size).toBe(3);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));

		for (const el of inputs()) await type(el, "wrong");
		await click(screen.getByRole("button", { name: t("unlock.start.check.done") }));
		expect(alertText()).toBe(t("unlock.start.check.mismatch"));
		expect(entered).toHaveLength(0);

		await click(screen.getByRole("button", { name: t("unlock.start.check.again") }));
		expect(screen.getAllByRole("listitem").filter((li) => !li.closest("ol.steps")).map((li) => li.textContent)).toEqual(words);
		await click(screen.getByRole("button", { name: t("unlock.start.phrase.saved") }));

		const again = inputs();
		const positions2 = again.map((el) => Number(/\d+/.exec(document.querySelector(`label[for="${el.id}"]`).textContent)[0]));
		for (const [i, el] of again.entries()) await type(el, ` ${words[positions2[i] - 1].toUpperCase()} `);
		await click(screen.getByRole("button", { name: t("unlock.start.check.done") }));
		await vi.waitFor(() => expect(entered).toHaveLength(1));
		expect(entered[0][1]).toBe("newbie");
		expect(entered[0][2]).toBeInstanceOf(Uint8Array);
		expect(stored[0][4]).toBe(words.join(" "));
	});
});
