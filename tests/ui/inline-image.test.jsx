// Картинка в тексте поста: кнопка панели -> файл в лоток + ![..](att:pending-…) у курсора;
// при отправке временная ссылка становится att:<digest> загруженного вложения.
// Показ: MarkdownView рисует вложение на месте ссылки, внешние картинки — ссылкой.
import { describe, test, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/preact";
import { act } from "preact/test-utils";

const editor = vi.hoisted(() => ({ text: "", props: null }));
vi.mock("../../src/ui/editor/editor.jsx", () => ({
	default: (props) => {
		editor.props = props;
		if (props.handleRef)
			props.handleRef.current = {
				flush: () => editor.text,
				insertImages: (list) => {
					editor.text += list.map(({ src, alt }) => `![${alt}](${src})`).join("");
				},
			};
		return <div data-testid="editor" />;
	},
}));
vi.mock("../../src/domain/content/post-drafts.js", () => ({
	newPostDraftKey: (id) => "new:" + id,
	editPostDraftKey: (id) => "edit:" + id,
	getPostDraft: async () => null,
	savePostDraft: async () => {},
	clearPostDraft: async () => {},
}));
const calls = vi.hoisted(() => ({ create: [] }));
vi.mock("../../src/domain/content/post.js", () => ({
	createDraftPost: async (_o, _d, channelId, data) => (calls.create.push(data), { postId: "p1" }),
	publishPost: async () => {},
	editPost: async () => {},
}));
const D1 = "d".repeat(64);
const D2 = "e".repeat(64);
const trayState = vi.hoisted(() => ({ items: [] }));
vi.mock("../../src/ui/hooks/use-attachment-tray.js", () => ({
	useAttachmentTray: () => ({
		items: trayState.items,
		errors: [],
		addFiles: (files) => trayState.items.push(...files.map((file, i) => ({ id: "t" + trayState.items.length + i, file, name: file.name }))),
		addFromStorage: () => {},
		remove: () => {},
		clear: () => (trayState.items.length = 0),
		uploadAll: async () => trayState.items.map((it, i) => ({ manifestDigest: [D1, D2][i], name: it.name, mime: "image/png", size: 1 })),
	}),
}));
vi.mock("../../src/ui/components/media/attachment-tray.jsx", () => ({ default: () => null }));

const { PostComposer } = await import("../../src/ui/components/channel-shared.jsx");
const MarkdownView = (await import("../../src/ui/components/markdown-view.jsx")).default;

afterEach(() => {
	cleanup();
	editor.text = "";
	trayState.items.length = 0;
	calls.create.length = 0;
});

describe("картинка в тексте: форма", () => {
	test("кнопка открывает выбор файла; файл — в лоток, в текст — временная ссылка; при отправке — digest", async () => {
		render(<PostComposer ownerPubkey="me" privKey={null} dbKey={null} channelId="c1" limiter={{ tryAction: () => true }} onPublished={() => {}} onCancel={() => {}} />);
		await act(async () => {});
		const input = screen.getByTestId("inline-image-input");
		expect(input.accept).toBe("image/*");
		const clicked = vi.fn();
		input.addEventListener("click", clicked);
		act(() => editor.props.onImage());
		expect(clicked).toHaveBeenCalledOnce();

		editor.text = "Смотри: ";
		const cat = new File(["x"], "кот.png", { type: "image/png" });
		const notImage = new File(["x"], "a.txt", { type: "text/plain" });
		await act(async () => fireEvent.change(input, { target: { files: [cat, notImage] } }));
		expect(trayState.items.map((i) => i.file)).toEqual([cat]);
		expect(editor.text).toMatch(/^Смотри: !\[кот\]\(att:pending-[0-9a-f-]{36}\)$/);

		await act(async () => fireEvent.submit(screen.getByTestId("editor").closest("form")));
		await act(async () => {});
		expect(calls.create).toHaveLength(1);
		expect(calls.create[0].text).toBe(`Смотри: ![кот](att:${D1})`);
		expect(calls.create[0].attachments.map((a) => a.manifestDigest)).toEqual([D1]);
	});

	test("временная ссылка без файла (файл убрали из лотка) уходит подписью", async () => {
		render(<PostComposer ownerPubkey="me" privKey={null} dbKey={null} channelId="c1" limiter={{ tryAction: () => true }} onPublished={() => {}} onCancel={() => {}} />);
		await act(async () => {});
		editor.text = "А ![пёс](att:pending-123e4567-e89b-42d3-a456-426614174000) Б";
		await act(async () => fireEvent.submit(screen.getByTestId("editor").closest("form")));
		await act(async () => {});
		expect(calls.create[0].text).toBe("А пёс Б");
	});
});

describe("картинка в тексте: показ", () => {
	const att = { manifestDigest: D1, name: "кот.png", mime: "image/png", size: 1 };
	test("att:<digest> своего вложения рисуется на месте ссылки", () => {
		const renderAttachment = (a) => <img data-testid="inline-att" alt={a.name} />;
		const { container } = render(<MarkdownView source={`до ![кот](att:${D1}) после`} profile="rich" attachments={[att]} renderAttachment={renderAttachment} />);
		const img = screen.getByTestId("inline-att");
		expect(img.alt).toBe("кот.png");
		expect(img.closest(".md-attachment")).toBeTruthy();
		expect(container.textContent).toContain("до");
		expect(container.textContent).toContain("после");
		expect(container.querySelector('[src^="att:"], [href^="att:"]')).toBeNull();
	});

	test("чужой digest или нет renderAttachment — только подпись, без src/href", () => {
		const { container } = render(<MarkdownView source={`![кот](att:${D2})`} profile="rich" attachments={[att]} renderAttachment={() => <img />} />);
		expect(container.textContent).toBe("кот");
		expect(container.querySelector("img, a")).toBeNull();
		cleanup();
		const r2 = render(<MarkdownView source={`![кот](att:${D1})`} profile="rich" />);
		expect(r2.container.textContent).toBe("кот");
		expect(r2.container.querySelector("img, a")).toBeNull();
	});
});
