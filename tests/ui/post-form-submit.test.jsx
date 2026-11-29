// Формы поста отправляют ТОЧНЫЙ исходник (flush редактора), а не текст с паузой ввода,
// и проверяют длину по нему же.
import { describe, test, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/preact";
import { act } from "preact/test-utils";

const editor = vi.hoisted(() => ({ exact: "", onChange: null }));
vi.mock("../../src/ui/editor/editor.jsx", () => ({
	default: ({ handleRef, initialSource, onChange }) => {
		// Редактор, у которого onChange ещё не сработал (пауза ввода), а flush знает точный текст.
		if (handleRef) handleRef.current = { flush: () => editor.exact };
		editor.onChange = onChange;
		return <div data-testid="editor" data-source={initialSource} />;
	},
}));
// Черновики — в памяти (сама таблица проверена в tests/post-drafts.test.js).
const drafts = vi.hoisted(() => new Map());
vi.mock("../../src/domain/content/post-drafts.js", () => ({
	newPostDraftKey: (id) => "new:" + id,
	editPostDraftKey: (id) => "edit:" + id,
	getPostDraft: async (owner, dbKey, key) => drafts.get(owner + "|" + key) ?? null,
	savePostDraft: async (owner, dbKey, key, d) => void drafts.set(owner + "|" + key, { ...d }),
	clearPostDraft: async (owner, key) => void drafts.delete(owner + "|" + key),
}));
const calls = vi.hoisted(() => ({ create: [], edit: [] }));
vi.mock("../../src/domain/content/post.js", () => ({
	createDraftPost: async (_o, _d, channelId, data) => (calls.create.push({ channelId, ...data }), { postId: "p1" }),
	publishPost: async () => {},
	editPost: async (_o, _p, _d, postId, data) => calls.edit.push({ postId, ...data }),
}));

const { PostComposer, PostEditForm } = await import("../../src/ui/components/channel-shared.jsx");
const { t, currentLocale } = await import("../../src/ui/signals/i18n.js");

const limiter = { tryAction: () => true };
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	drafts.clear();
	calls.create.length = 0;
	calls.edit.length = 0;
});

describe("формы поста: отправка", () => {
	test("новый пост уходит с точным исходником редактора", async () => {
		const onPublished = vi.fn();
		render(<PostComposer ownerPubkey="me" privKey={null} dbKey={null} channelId="c1" limiter={limiter} onPublished={onPublished} onCancel={() => {}} />);
		editor.exact = "точный **текст**";
		await act(async () => fireEvent.submit(screen.getByTestId("editor").closest("form")));
		await act(async () => {});
		expect(calls.create).toEqual([{ channelId: "c1", text: "точный **текст**", attachments: [], title: null }]);
		expect(onPublished).toHaveBeenCalledOnce();
	});

	test("слишком длинный точный текст не уходит, даже если отложенный короткий", async () => {
		render(<PostComposer ownerPubkey="me" privKey={null} dbKey={null} channelId="c1" limiter={limiter} onPublished={() => {}} onCancel={() => {}} />);
		editor.exact = "a".repeat(40001);
		await act(async () => fireEvent.submit(screen.getByTestId("editor").closest("form")));
		expect(calls.create).toEqual([]);
	});

	test("правка поста сохраняет точный исходник", async () => {
		const post = { id: "p9", channelId: "c1", text: "было", title: null, attachments: [] };
		render(<PostEditForm post={post} ownerPubkey="me" privKey={null} dbKey={null} limiter={limiter} onSaved={() => {}} onCancel={() => {}} />);
		editor.exact = "стало";
		await act(async () => fireEvent.click(screen.getByRole("button", { name: t("common.save") })));
		expect(calls.edit).toEqual([{ postId: "p9", text: "стало", attachments: [], title: null }]);
	});
});

const composer = (extra = {}) => <PostComposer ownerPubkey="me" privKey={null} dbKey={new Uint8Array(32)} channelId="c1" limiter={limiter} onPublished={() => {}} onCancel={() => {}} {...extra} />;
const flushPromises = () => act(async () => {});

describe("черновики постов", () => {
	test("набранное сохраняется через 1 с и возвращается при новом открытии формы", async () => {
		vi.useFakeTimers();
		const first = render(composer());
		await flushPromises();
		act(() => editor.onChange("мой **текст**"));
		fireEvent.input(document.getElementById("new-post-title"), { target: { value: "Тема" } });
		expect(drafts.size).toBe(0);
		await act(async () => vi.advanceTimersByTime(1000));
		expect(drafts.get("me|new:c1")).toEqual({ text: "мой **текст**", title: "Тема" });
		first.unmount();
		render(composer());
		await flushPromises();
		expect(screen.getByTestId("editor").dataset.source).toBe("мой **текст**");
		expect(document.getElementById("new-post-title").value).toBe("Тема");
	});

	test("уход из формы до паузы не теряет хвост ввода", async () => {
		vi.useFakeTimers();
		const view = render(composer());
		await flushPromises();
		act(() => editor.onChange("быстро"));
		view.unmount();
		await flushPromises();
		expect(drafts.get("me|new:c1")?.text).toBe("быстро");
	});

	test("после публикации черновик стёрт", async () => {
		drafts.set("me|new:c1", { text: "было", title: "" });
		render(composer());
		await flushPromises();
		editor.exact = "было";
		await act(async () => fireEvent.submit(screen.getByTestId("editor").closest("form")));
		expect(calls.create).toHaveLength(1);
		expect(drafts.size).toBe(0);
	});

	test("«Отмена» стирает черновик, и закрывающийся редактор его не воскрешает", async () => {
		vi.useFakeTimers();
		drafts.set("me|new:c1", { text: "было", title: "" });
		const onCancel = vi.fn();
		render(composer({ onCancel }));
		await flushPromises();
		act(() => editor.onChange("правлю"));
		await act(async () => fireEvent.click(screen.getByRole("button", { name: t("common.cancel") })));
		act(() => editor.onChange("последний flush"));
		await act(async () => vi.advanceTimersByTime(5000));
		expect(onCancel).toHaveBeenCalledOnce();
		expect(drafts.size).toBe(0);
	});

	test("правка поста: свой черновик; вернул как было — черновик удалён", async () => {
		vi.useFakeTimers();
		const post = { id: "p9", channelId: "c1", text: "оригинал", title: "Т", attachments: [] };
		const form = () => <PostEditForm post={post} ownerPubkey="me" privKey={null} dbKey={new Uint8Array(32)} limiter={limiter} onSaved={() => {}} onCancel={() => {}} />;
		drafts.set("me|edit:p9", { text: "оригинал и правка", title: "Т" });
		const view = render(form());
		await flushPromises();
		expect(screen.getByTestId("editor").dataset.source).toBe("оригинал и правка");
		act(() => editor.onChange("оригинал"));
		await act(async () => vi.advanceTimersByTime(1000));
		expect(drafts.has("me|edit:p9")).toBe(false);
		view.unmount();
		expect(drafts.has("me|new:c1")).toBe(false);
	});

	test("черновик не перетирает то, что уже начали набирать", async () => {
		let release;
		drafts.set("me|new:c1", { text: "старый", title: "" });
		const mod = await import("../../src/domain/content/post-drafts.js");
		const spy = vi.spyOn(mod, "getPostDraft").mockImplementationOnce(() => new Promise((r) => (release = () => r({ text: "старый", title: "" }))));
		render(composer());
		act(() => editor.onChange("новое"));
		await act(async () => release());
		expect(screen.getByTestId("editor").dataset.source).toBe("");
		spy.mockRestore();
	});
});

describe("пост из одного вложения", () => {
	test("без текста, но с одним файлом — кнопка «Опубликовать» доступна; без файла — нет", async () => {
		render(composer());
		await flushPromises();
		const publishBtn = screen.getByRole("button", { name: new RegExp(t("channel.composer.publishButton")) });
		expect(publishBtn.disabled).toBe(true);
		const input = document.querySelector('input[type="file"]:not([data-testid])');
		await act(async () => fireEvent.change(input, { target: { files: [new File(["x"], "a.png", { type: "image/png" })] } }));
		expect(publishBtn.disabled).toBe(false);
	});
});

describe("счётчик объёма поста", () => {
	test("до 80 % молчит, с 80 % показывает процент, за пределом — ошибка и кнопка неактивна", async () => {
		vi.useFakeTimers();
		render(composer());
		await flushPromises();
		const publishBtn = () => screen.getByRole("button", { name: new RegExp(t("channel.composer.publishButton")) });
		act(() => editor.onChange("a".repeat(31000)));
		expect(screen.queryByText(/%/)).toBeNull();
		act(() => editor.onChange("a".repeat(34000)));
		expect(screen.getByText(t("channel.composer.sizeMeter", { percent: 85 }))).toBeTruthy();
		expect(publishBtn().disabled).toBe(false);
		act(() => editor.onChange("ж".repeat(40000)));
		expect(screen.queryByRole("alert")).toBeNull();
		expect(publishBtn().disabled).toBe(false);
		act(() => editor.onChange("ж".repeat(40001)));
		expect(screen.getByRole("alert").textContent).toBe(t("channel.composer.tooLongError", { max: (40000).toLocaleString(currentLocale.value) }));
		expect(publishBtn().disabled).toBe(true);
	});
});
