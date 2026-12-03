// Редактор поста (ui/editor): ввод с автозаменами, кнопки панели и правка без потерь.
// Текст вводится через тот же путь, что и в браузере (handleTextInput -> правила ввода),
// результат проверяется по Markdown, который редактор отдаёт наружу (onChange).
import { describe, test, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/preact";
import { act } from "preact/test-utils";
import { TextSelection } from "prosemirror-state";
import PostEditor, { SERIALIZE_DELAY_MS } from "../../src/ui/editor/editor.jsx";
import { t } from "../../src/ui/signals/i18n.js";

afterEach(cleanup);

// last() — исходник «как при отправке формы»: handle.flush() собирает его сразу, без паузы.
function mount(initialSource = "") {
	let view;
	const changes = [];
	const handle = { current: null };
	const utils = render(<PostEditor initialSource={initialSource} onChange={(md) => changes.push(md)} onView={(v) => (view = v)} handleRef={handle} />);
	return { view: () => view, last: () => handle.current.flush(), changes, handle, unmount: utils.unmount };
}

function type(view, text) {
	for (const ch of text) {
		const { from, to } = view.state.selection;
		const handled = view.someProp("handleTextInput", (f) => f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)));
		if (!handled) act(() => view.dispatch(view.state.tr.insertText(ch, from, to)));
	}
}

function key(view, keyName, mods = {}) {
	const event = new KeyboardEvent("keydown", { key: keyName, ...mods });
	return view.someProp("handleKeyDown", (f) => f(view, event));
}

function selectText(view, needle) {
	let found = null;
	view.state.doc.descendants((node, pos) => {
		if (found === null && node.isText && node.text.includes(needle)) found = pos + node.text.indexOf(needle);
	});
	act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, found, found + needle.length))));
}

describe("редактор поста: автозамены", () => {
	test("**слово** и *слово* после пробела — пробел остаётся, слово оформлено", () => {
		const ed = mount();
		type(ed.view(), "hello **word** and *it* end");
		expect(ed.view().state.doc.textContent).toBe("hello word and it end");
		expect(ed.last()).toBe("hello **word** and *it* end");
	});

	test("в начале строки тоже работает", () => {
		const ed = mount();
		type(ed.view(), "**bold** x");
		expect(ed.last()).toBe("**bold** x");
	});

	test("блочные автозамены: заголовок, цитата, списки, код", () => {
		const cases = [
			["## Заголовок", "## Заголовок"],
			["> цитата", "> цитата"],
			["- пункт", "- пункт"],
			["1. первый", "1. первый"],
		];
		for (const [input, md] of cases) {
			const ed = mount();
			type(ed.view(), input);
			expect(ed.last(), input).toBe(md);
			cleanup();
		}
		const ed = mount();
		type(ed.view(), "```");
		expect(ed.view().state.doc.firstChild.type.name).toBe("code_block");
	});
});

describe("редактор поста: панель", () => {
	const button = (key) => screen.getByRole("button", { name: t(key) });

	test("жирный и курсив по выделению", async () => {
		const ed = mount("один два три");
		selectText(ed.view(), "два");
		await act(async () => fireEvent.click(button("markdownToolbar.boldAria")));
		expect(ed.last()).toBe("один **два** три");
		selectText(ed.view(), "три");
		await act(async () => fireEvent.click(button("markdownToolbar.italicAria")));
		expect(ed.last()).toBe("один **два** *три*");
	});

	test("заголовок по кругу H1 -> H2 -> H3 -> абзац", async () => {
		const ed = mount("строка");
		selectText(ed.view(), "строка");
		const results = [];
		for (let i = 0; i < 4; i++) {
			await act(async () => fireEvent.click(button("postEditor.headingAria")));
			results.push(ed.last());
		}
		expect(results).toEqual(["# строка", "## строка", "### строка", "строка"]);
	});

	test("цитата, маркированный и нумерованный список, блок кода", async () => {
		const run = async (key, expected) => {
			const ed = mount("текст");
			selectText(ed.view(), "текст");
			await act(async () => fireEvent.click(button(key)));
			expect(ed.last(), key).toBe(expected);
			cleanup();
		};
		await run("markdownToolbar.quoteAria", "> текст");
		await run("postEditor.bulletListAria", "- текст");
		await run("postEditor.orderedListAria", "1. текст");
		await run("postEditor.codeAria", "```\nтекст\n```");
	});

	test("ссылка: панель вместо prompt — безопасный адрес ставится, javascript: и //host отклоняются", async () => {
		const ed = mount("сайт");
		selectText(ed.view(), "сайт");
		const prompt = vi.fn();
		const savedPrompt = window.prompt;
		window.prompt = prompt;
		await act(async () => fireEvent.click(button("markdownToolbar.linkAria")));
		const dialog = screen.getByRole("dialog", { name: t("postEditor.linkTitle") });
		const urlInput = screen.getByLabelText(t("postEditor.linkUrlLabel"));
		expect(screen.getByLabelText(t("postEditor.linkTextLabel")).value).toBe("сайт");
		expect(screen.queryByRole("button", { name: t("postEditor.linkRemove") })).toBeNull();
		const done = screen.getByRole("button", { name: t("postEditor.linkDone") });
		expect(done.disabled).toBe(true);
		for (const bad of ["javascript:alert(1)", "//evil.example", "/relative"]) {
			await act(async () => fireEvent.input(urlInput, { target: { value: bad } }));
			await act(async () => fireEvent.click(done));
			expect(screen.getByRole("alert").textContent).toBe(t("postEditor.linkRejected"));
			expect(dialog.isConnected).toBe(true);
		}
		expect(ed.last()).toBe("сайт");
		await act(async () => fireEvent.input(urlInput, { target: { value: "example.com" } }));
		await act(async () => fireEvent.keyDown(urlInput, { key: "Enter" }));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(ed.last()).toBe("[сайт](https://example.com)");
		expect(prompt).not.toHaveBeenCalled();
		window.prompt = savedPrompt;
	});

	test("ссылка: курсор внутри — правка адреса и текста целиком; «Убрать» снимает; «Отмена» ничего не меняет", async () => {
		const ed = mount("до [сайт](https://a.example) после");
		const placeCursor = (needle, shift) => {
			let pos = null;
			ed.view().state.doc.descendants((node, p) => {
				if (pos === null && node.isText && node.text.includes(needle)) pos = p + node.text.indexOf(needle) + shift;
			});
			act(() => ed.view().dispatch(ed.view().state.tr.setSelection(TextSelection.create(ed.view().state.doc, pos))));
		};
		placeCursor("сайт", 2);
		await act(async () => fireEvent.click(button("markdownToolbar.linkAria")));
		expect(screen.getByLabelText(t("postEditor.linkUrlLabel")).value).toBe("https://a.example");
		await act(async () => fireEvent.click(screen.getByRole("button", { name: t("common.cancel") })));
		expect(ed.last()).toBe("до [сайт](https://a.example) после");

		await act(async () => fireEvent.click(button("markdownToolbar.linkAria")));
		await act(async () => fireEvent.input(screen.getByLabelText(t("postEditor.linkUrlLabel")), { target: { value: "https://b.example" } }));
		await act(async () => fireEvent.input(screen.getByLabelText(t("postEditor.linkTextLabel")), { target: { value: "новый сайт" } }));
		await act(async () => fireEvent.click(screen.getByRole("button", { name: t("postEditor.linkDone") })));
		expect(ed.last()).toBe("до [новый сайт](https://b.example) после");

		placeCursor("новый", 1);
		await act(async () => fireEvent.click(button("markdownToolbar.linkAria")));
		await act(async () => fireEvent.click(screen.getByRole("button", { name: t("postEditor.linkRemove") })));
		expect(ed.last()).toBe("до новый сайт после");
	});

	test("ссылка без выделения: вставляется с текстом из поля, а без текста — адресом", async () => {
		const ed = mount("абв");
		act(() => ed.view().dispatch(ed.view().state.tr.setSelection(TextSelection.atEnd(ed.view().state.doc))));
		await act(async () => fireEvent.click(button("markdownToolbar.linkAria")));
		await act(async () => fireEvent.input(screen.getByLabelText(t("postEditor.linkUrlLabel")), { target: { value: "mailto:me@example.com" } }));
		await act(async () => fireEvent.click(screen.getByRole("button", { name: t("postEditor.linkDone") })));
		expect(ed.last()).toBe("абв<mailto:me@example.com>");
	});
});


describe("редактор поста: панель — отмена, «Ещё», иконки", () => {
	const button = (key) => screen.getByRole("button", { name: t(key) });

	test("отменить/повторить: недоступны без истории, откатывают и возвращают правку", async () => {
		const ed = mount("текст");
		expect(button("postEditor.undoAria").disabled).toBe(true);
		expect(button("postEditor.redoAria").disabled).toBe(true);
		selectText(ed.view(), "текст");
		await act(async () => fireEvent.click(button("markdownToolbar.boldAria")));
		expect(ed.last()).toBe("**текст**");
		selectText(ed.view(), "текст");
		expect(button("markdownToolbar.boldAria").getAttribute("aria-pressed")).toBe("true");
		await act(async () => fireEvent.click(button("postEditor.undoAria")));
		expect(ed.last()).toBe("текст");
		expect(button("postEditor.redoAria").disabled).toBe(false);
		await act(async () => fireEvent.click(button("postEditor.redoAria")));
		expect(ed.last()).toBe("**текст**");
	});

	test("«Ещё» открывает лист с остальными действиями; действие применяется и лист закрывается", async () => {
		const ed = mount("текст");
		selectText(ed.view(), "текст");
		await act(async () => fireEvent.click(button("postEditor.moreAria")));
		const sheet = screen.getByRole("dialog", { name: t("postEditor.moreTitle") });
		const labels = [...sheet.querySelectorAll(".sheet-action")].map((b) => b.textContent.trim());
		expect(labels).toEqual([t("postEditor.headingAria"), t("markdownToolbar.quoteAria"), t("postEditor.bulletListAria"), t("postEditor.orderedListAria"), t("postEditor.codeAria")]);
		await act(async () => fireEvent.click([...sheet.querySelectorAll(".sheet-action")][3]));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(ed.last()).toBe("1. текст");
	});

	test("каждая кнопка — со своей подписью и иконкой; у списков иконки разные", () => {
		mount("x");
		const row = screen.getByRole("toolbar");
		for (const b of row.querySelectorAll("button")) {
			expect(b.getAttribute("aria-label")).toBeTruthy();
			expect(b.getAttribute("title")).toBe(b.getAttribute("aria-label"));
			expect(b.querySelector("svg")).toBeTruthy();
		}
		const pathOf = (key) => button(key).querySelector("path").getAttribute("d");
		expect(pathOf("postEditor.bulletListAria")).not.toBe(pathOf("postEditor.orderedListAria"));
	});
});

describe("редактор поста: картинка в тексте", () => {
	test("кнопка «Картинка» есть только с onImage и зовёт его", async () => {
		mount("x");
		expect(screen.queryByRole("button", { name: t("postEditor.imageAria") })).toBeNull();
		cleanup();
		const onImage = vi.fn();
		render(<PostEditor initialSource="x" onChange={() => {}} onImage={onImage} />);
		const btn = screen.getByRole("button", { name: t("postEditor.imageAria") });
		expect(btn.querySelector("svg")).toBeTruthy();
		await act(async () => fireEvent.click(btn));
		expect(onImage).toHaveBeenCalledOnce();
	});

	test("insertImages ставит картинки у курсора и не трогает остальной текст", () => {
		const ed = mount("до после");
		const view = ed.view();
		const pos = view.state.doc.textContent.indexOf(" ") + 2;
		view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
		act(() => ed.handle.current.insertImages([{ src: "att:pending-1", alt: "кот" }, { src: "att:pending-2", alt: "пёс" }]));
		expect(ed.last()).toBe("до ![кот](att:pending-1)![пёс](att:pending-2)после");
	});
});

describe("редактор поста: правка без потерь", () => {
	test("правка одного слова не трогает картинку, перенос, ~~зачёркнутое~~ и чекбоксы", () => {
		const source = "Фото ![кот](https://x/c.png) тут\\\nвторая строка\n\n~~старое~~ новое\n\n- [ ] купить\n- [x] позвонить";
		const ed = mount(source);
		selectText(ed.view(), "новое");
		type(ed.view(), "свежее");
		expect(ed.last()).toBe(source.replace("новое", "свежее"));
	});

	test("картинка в редакторе — подпись, без <img> (чужой адрес не грузится)", () => {
		mount("![кот](https://evil.example/px.png)");
		// prosemirror-view ≥1.42.6 ставит служебный img.ProseMirror-separator у atomic-узлов
		// (курсор); контентной картинки с чужим src быть не должно.
		expect(document.querySelector(".post-editor img:not(.ProseMirror-separator)")).toBeNull();
		expect(document.querySelector('.post-editor img[src*="evil.example"]')).toBeNull();
		expect(document.querySelector(".post-editor [data-md-image]").textContent).toBe("кот");
	});

	test("Shift+Enter — перенос внутри абзаца; Enter — новый абзац", () => {
		const ed = mount();
		type(ed.view(), "раз");
		act(() => key(ed.view(), "Enter", { shiftKey: true }));
		type(ed.view(), "два");
		expect(ed.last()).toBe("раз\\\nдва");
		act(() => key(ed.view(), "Enter"));
		type(ed.view(), "три");
		expect(ed.last()).toBe("раз\\\nдва\n\nтри");
	});
});

describe("редактор поста: сборка Markdown с паузой", () => {
	test("ввод 40 символов в большой документ — ни одной сборки до паузы, одна после", () => {
		vi.useFakeTimers();
		try {
			const big = Array.from({ length: 200 }, (_, i) => `Абзац ${i} с **жирным** и [ссылкой](https://example.com/${i}).`).join("\n\n");
			const ed = mount(big);
			act(() => ed.view().dispatch(ed.view().state.tr.setSelection(TextSelection.atEnd(ed.view().state.doc))));
			type(ed.view(), "x".repeat(40));
			expect(ed.changes).toHaveLength(0);
			act(() => vi.advanceTimersByTime(SERIALIZE_DELAY_MS - 1));
			expect(ed.changes).toHaveLength(0);
			act(() => vi.advanceTimersByTime(1));
			expect(ed.changes).toHaveLength(1);
			expect(ed.changes[0].endsWith("x".repeat(40))).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	test("flush() — точный исходник сразу; уход из редактора отдаёт хвост ввода", () => {
		vi.useFakeTimers();
		try {
			const ed = mount("старт");
			act(() => ed.view().dispatch(ed.view().state.tr.setSelection(TextSelection.atEnd(ed.view().state.doc))));
			type(ed.view(), " и ещё");
			expect(ed.handle.current.flush()).toBe("старт и ещё");
			expect(ed.changes).toEqual(["старт и ещё"]);
			type(ed.view(), "!");
			ed.unmount();
			expect(ed.changes.at(-1)).toBe("старт и ещё!");
			act(() => vi.advanceTimersByTime(1000));
			expect(ed.changes).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});
});
