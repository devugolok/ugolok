// «Тихая комната» — форма записи на планшете и компьютере: раскладка по ширине, карта текста,
// фокус на абзаце, выход по Esc, кольцо предела и доступность. На телефоне — прежняя форма.
import { describe, test, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/preact";
import { act } from "preact/test-utils";
import { TextSelection } from "prosemirror-state";
import PostEditor from "../../src/ui/editor/editor.jsx";
import { QuietRoomBar } from "../../src/ui/editor/quiet-room.jsx";
import { t, tPlural } from "../../src/ui/signals/i18n.js";

vi.mock("../../src/domain/content/post-drafts.js", () => ({
	newPostDraftKey: (id) => "new:" + id,
	editPostDraftKey: (id) => "edit:" + id,
	getPostDraft: async () => null,
	savePostDraft: async () => {},
	clearPostDraft: async () => {},
}));
vi.mock("../../src/domain/content/post.js", () => ({
	createDraftPost: async () => ({ postId: "p1" }),
	publishPost: async () => {},
	editPost: async () => {},
}));
const { PostComposer, PostEditForm, countWords } = await import("../../src/ui/components/channel-shared.jsx");

// Ширина окна и prefers-reduced-motion для matchMedia (happy-dom вёрстку не считает).
const screenState = { width: 1280, reduce: false };
function fakeMatchMedia(query) {
	let matches = false;
	const min = /min-width:\s*([\d.]+)em/.exec(query);
	if (min) matches = screenState.width >= Number(min[1]) * 16;
	if (/prefers-reduced-motion:\s*reduce/.test(query)) matches = screenState.reduce;
	return { matches, media: query, addEventListener() {}, removeEventListener() {} };
}
const realMatchMedia = window.matchMedia;
beforeEach(() => {
	window.matchMedia = fakeMatchMedia;
	localStorage.clear();
});
afterEach(() => {
	cleanup();
	window.matchMedia = realMatchMedia;
	screenState.width = 1280;
	screenState.reduce = false;
	document.querySelectorAll("[data-test-modal]").forEach((n) => n.remove());
});

const limiter = { tryAction: () => true };
const composer = () => <PostComposer ownerPubkey="me" privKey={null} dbKey={null} channelId="c1" limiter={limiter} onPublished={() => {}} onCancel={() => {}} />;
const toolbar = () => screen.getByRole("toolbar", { name: t("postEditor.toolbarAria") });
const outline = () => screen.queryByRole("navigation", { name: t("postEditor.room.outlineTitle") });
const exitButton = () => screen.queryByRole("button", { name: t("postEditor.room.exitAria") });
const form = () => document.querySelector("form.composer-card");

function mountEditor(source, room) {
	let view;
	render(<PostEditor initialSource={source} onChange={() => {}} onView={(v) => (view = v)} room={room} />);
	return () => view;
}

describe("тихая комната: раскладка по ширине", () => {
	test("телефон (390 px): обычная форма, без комнаты, карты и кольца — как было", () => {
		screenState.width = 390;
		render(composer());
		expect(form().classList.contains("composer-card--room")).toBe(false);
		expect(form().classList.contains("is-fullscreen")).toBe(false);
		expect(exitButton()).toBeNull();
		expect(outline()).toBeNull();
		expect(toolbar().getAttribute("aria-orientation")).toBeNull();
		// Полноэкранный режим телефона — прежний, без элементов комнаты.
		fireEvent.click(screen.getByRole("button", { name: t("channel.composer.fullscreenEnter") }));
		expect(form().classList.contains("is-fullscreen")).toBe(true);
		expect(form().classList.contains("composer-card--room")).toBe(false);
		expect(screen.queryByRole("meter")).toBeNull();
	});

	test("планшет (820 px): форма сразу в комнате, панель — горизонтальная полоса, карты нет", () => {
		screenState.width = 820;
		render(composer());
		expect(form().classList.contains("composer-card--room")).toBe(true);
		expect(toolbar().getAttribute("aria-orientation")).toBe("horizontal");
		expect(outline()).toBeNull();
		expect(exitButton()).not.toBeNull();
		expect(screen.getByRole("meter", { name: t("postEditor.room.fillAria") })).toBeTruthy();
	});

	test("компьютер (1280 px): панель колонкой и «Карта текста»", () => {
		render(composer());
		expect(form().classList.contains("composer-card--room")).toBe(true);
		expect(toolbar().getAttribute("aria-orientation")).toBe("vertical");
		expect(outline()).not.toBeNull();
	});

	test("правка поста на компьютере тоже открывается в комнате", () => {
		const post = { id: "p9", channelId: "c1", text: "# Тема\n\nтекст", title: null, attachments: [] };
		render(<PostEditForm post={post} ownerPubkey="me" privKey={null} dbKey={null} limiter={limiter} onSaved={() => {}} onCancel={() => {}} />);
		expect(form().classList.contains("composer-card--room")).toBe(true);
		expect(screen.getByText(t("channel.composer.editPostHeading"))).toBeTruthy();
	});
});

describe("тихая комната: выход", () => {
	test("Esc выводит к обычной форме, текст на месте; кнопка «Выйти» — так же", async () => {
		render(composer());
		const editorText = () => document.querySelector(".post-editor .ProseMirror").textContent;
		const view = () => document.querySelector(".post-editor .ProseMirror");
		expect(view()).not.toBeNull();
		await act(async () => fireEvent.keyDown(document, { key: "Escape" }));
		expect(form().classList.contains("composer-card--room")).toBe(false);
		expect(form().classList.contains("is-fullscreen")).toBe(false);
		expect(outline()).toBeNull();
		expect(editorText()).toBe("");
		// Обратно — кнопкой «Во весь экран», и выход кнопкой.
		fireEvent.click(screen.getByRole("button", { name: t("channel.composer.fullscreenEnter") }));
		expect(form().classList.contains("composer-card--room")).toBe(true);
		const exit = exitButton();
		expect(exit.getAttribute("aria-keyshortcuts")).toBe("Escape");
		fireEvent.click(exit);
		expect(form().classList.contains("composer-card--room")).toBe(false);
	});

	test("Esc в открытом окне поверх формы закрывает только окно, не комнату", async () => {
		render(composer());
		const modal = document.createElement("div");
		modal.setAttribute("aria-modal", "true");
		modal.dataset.testModal = "1";
		document.body.append(modal);
		await act(async () => fireEvent.keyDown(document, { key: "Escape" }));
		expect(form().classList.contains("composer-card--room")).toBe(true);
	});

	test("набранный текст переживает выход из комнаты", () => {
		let view;
		const { rerender } = render(<PostEditor initialSource="" onChange={() => {}} onView={(v) => (view = v)} room={{ wide: true }} />);
		act(() => view.dispatch(view.state.tr.insertText("мысль")));
		rerender(<PostEditor initialSource="" onChange={() => {}} onView={(v) => (view = v)} room={null} />);
		expect(document.querySelector(".post-editor .ProseMirror").textContent).toBe("мысль");
		expect(document.querySelector(".post-editor-toolbar--room")).toBeNull();
	});
});

describe("тихая комната: карта текста", () => {
	const source = "# Начало\n\nпервый абзац\n\n## Середина\n\nвторой абзац\n\n### Деталь\n\nтретий";

	test("заголовки по порядку, с уровнями; пусто — подсказка", () => {
		mountEditor(source, { wide: true });
		const items = outline().querySelectorAll("button");
		expect([...items].map((b) => b.textContent)).toEqual(["Начало", "Середина", "Деталь"]);
		expect(items[1].className).toContain("text-outline__item--l2");
		expect(items[2].className).toContain("text-outline__item--l3");
		cleanup();
		mountEditor("просто текст", { wide: true });
		expect(outline().textContent).toContain(t("postEditor.room.outlineEmpty"));
	});

	test("нажатие на пункт ставит курсор в раздел и отмечает его aria-current", () => {
		const scroll = vi.fn();
		const proto = HTMLElement.prototype.scrollIntoView;
		HTMLElement.prototype.scrollIntoView = scroll;
		try {
			const view = mountEditor(source, { wide: true });
			fireEvent.click(screen.getByRole("button", { name: "Середина" }));
			const { $from } = view().state.selection;
			expect($from.parent.type.name).toBe("heading");
			expect($from.parent.textContent).toBe("Середина");
			expect(screen.getByRole("button", { name: "Середина" }).getAttribute("aria-current")).toBe("location");
			expect(screen.getByRole("button", { name: "Начало" }).getAttribute("aria-current")).toBeNull();
			expect(scroll).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
		} finally {
			HTMLElement.prototype.scrollIntoView = proto;
		}
	});

	test("prefers-reduced-motion: переход без плавной прокрутки", () => {
		screenState.reduce = true;
		const scroll = vi.fn();
		const proto = HTMLElement.prototype.scrollIntoView;
		HTMLElement.prototype.scrollIntoView = scroll;
		try {
			mountEditor(source, { wide: true });
			fireEvent.click(screen.getByRole("button", { name: "Деталь" }));
			expect(scroll).toHaveBeenCalledWith({ block: "start", behavior: "auto" });
		} finally {
			HTMLElement.prototype.scrollIntoView = proto;
		}
	});

	test("курсор в тексте под заголовком подсвечивает его раздел", () => {
		const view = mountEditor(source, { wide: true });
		let pos = null;
		view().state.doc.descendants((node, p) => {
			if (pos === null && node.isText && node.text === "третий") pos = p + 2;
		});
		act(() => view().dispatch(view().state.tr.setSelection(TextSelection.create(view().state.doc, pos))));
		expect(screen.getByRole("button", { name: "Деталь" }).getAttribute("aria-current")).toBe("location");
	});
});

describe("тихая комната: фокус на абзаце", () => {
	test("по умолчанию включён; кнопка с aria-pressed выключает и запоминает выбор", () => {
		mountEditor("один\n\nдва", { wide: true });
		const btn = screen.getByRole("button", { name: t("postEditor.room.focusAria") });
		expect(btn.getAttribute("aria-pressed")).toBe("true");
		expect(document.querySelector(".post-editor").classList.contains("post-editor--focus")).toBe(true);
		fireEvent.click(btn);
		expect(btn.getAttribute("aria-pressed")).toBe("false");
		expect(document.querySelector(".post-editor").classList.contains("post-editor--focus")).toBe(false);
		cleanup();
		// Следующее открытие помнит: выключено.
		mountEditor("один", { wide: false });
		expect(screen.getByRole("button", { name: t("postEditor.room.focusAria") }).getAttribute("aria-pressed")).toBe("false");
	});

	test("блок с курсором помечен post-editor__current, остальные — нет", () => {
		const view = mountEditor("один\n\nдва\n\nтри", { wide: true });
		let pos = null;
		view().state.doc.descendants((node, p) => {
			if (pos === null && node.isText && node.text === "два") pos = p + 1;
		});
		act(() => view().dispatch(view().state.tr.setSelection(TextSelection.create(view().state.doc, pos))));
		const current = document.querySelectorAll(".post-editor__current");
		expect(current.length).toBe(1);
		expect(current[0].textContent).toBe("два");
	});

	test("вне комнаты кнопки фокуса нет и текст не приглушается", () => {
		mountEditor("один", null);
		expect(screen.queryByRole("button", { name: t("postEditor.room.focusAria") })).toBeNull();
		expect(document.querySelector(".post-editor--focus")).toBeNull();
	});
});

describe("тихая комната: полоса сверху", () => {
	test("кольцо — role=meter с процентом, слова — с правильным склонением", () => {
		render(<QuietRoomBar heading="Новая запись" words={5} fill={0.34} onExit={() => {}} />);
		const meter = screen.getByRole("meter", { name: t("postEditor.room.fillAria") });
		expect(meter.getAttribute("aria-valuenow")).toBe("34");
		expect(meter.getAttribute("aria-valuemax")).toBe("100");
		expect(meter.className).not.toContain("--warn");
		expect(screen.getByText(tPlural("postEditor.room.words", 5))).toBeTruthy();
	});

	test("с 80 % кольцо предупреждает, сверх предела — тревожное; aria-valuenow не выше 100", () => {
		const { rerender } = render(<QuietRoomBar heading="" words={1} fill={0.85} onExit={() => {}} />);
		expect(screen.getByRole("meter").className).toContain("quiet-room__ring--warn");
		rerender(<QuietRoomBar heading="" words={1} fill={1.2} onExit={() => {}} />);
		const meter = screen.getByRole("meter");
		expect(meter.className).toContain("quiet-room__ring--over");
		expect(meter.getAttribute("aria-valuenow")).toBe("100");
		expect(meter.getAttribute("aria-valuetext")).toContain("120");
	});

	test("все кнопки комнаты подписаны (aria-label) и доступны с клавиатуры", () => {
		render(composer());
		const room = form();
		for (const b of room.querySelectorAll(".post-editor-toolbar--room button, .quiet-room__bar button, .text-outline button")) {
			expect(b.getAttribute("aria-label") || b.textContent.trim()).toBeTruthy();
			expect(b.tabIndex).not.toBe(-1);
		}
	});
});

test("счётчик слов: кириллица, латиница, числа, дефис и апостроф", () => {
	expect(countWords("")).toBe(0);
	expect(countWords("Привет, мир! It's a well-known 42.")).toBe(6);
});
