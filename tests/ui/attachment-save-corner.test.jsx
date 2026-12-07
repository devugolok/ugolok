// «Сохранить к себе» у картинки: кнопка-иконка в углу кадра (папка с плюсом), подпись —
// aria-label и title, доступна с клавиатуры, итог — тостом и галочкой; у прочих вложений —
// прежняя строка-кнопка. Видимость по наведению — в att-save.css (вёрстку happy-dom не считает).
import { describe, test, expect, afterEach, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/preact";

const calls = { copy: 0, entry: 0, toasts: [] };
let resolveCopy = null;
vi.mock("../../src/ui/signals/files.js", () => ({
	initFiles: async () => {},
	createFileEntry: async () => {
		calls.entry += 1;
		return { ok: true };
	},
	treeState: { value: { nodes: new Map() } },
	getFileKeyFor: async () => null,
}));
vi.mock("../../src/domain/files/copy-attachment.js", () => ({
	prepareOwnCopy: () => {
		calls.copy += 1;
		return new Promise((r) => {
			resolveCopy = () => r({ kind: "new", name: "photo.jpg", manifestDigest: "m", fileKey: "k", mime: "image/jpeg" });
		});
	},
}));
vi.mock("../../src/ui/signals/toasts.js", () => ({ pushToast: (x) => calls.toasts.push(x.title) }));
vi.mock("../../src/domain/media/image-preview.js", () => ({ resolveImagePreviewUrl: () => new Promise(() => {}) }));
vi.mock("../../src/domain/media/plaintext-cache.js", () => ({ getPreviewUrl: () => "blob:fake", getPlaintextBytes: () => undefined }));

const { default: AttachmentView } = await import("../../src/ui/components/attachment-view.jsx");
const { t } = await import("../../src/ui/signals/i18n.js");
const { currentUser } = await import("../../src/ui/signals/auth.js");

const image = { type: "image", name: "photo.jpg", mime: "image/jpeg", size: 1000, manifestDigest: "abc" };
const origin = { kind: "post", id: "p1" };

beforeEach(() => {
	calls.copy = 0;
	calls.entry = 0;
	calls.toasts = [];
	currentUser.value = { id: "me" };
});
afterEach(cleanup);

describe("кнопка сохранения в углу картинки", () => {
	test("иконка-кнопка рядом с картинкой, подпись прежняя — в aria-label и title, без текста", () => {
		const { container } = render(<AttachmentView attachment={image} origin={origin} onOpen={() => {}} />);
		const wrap = container.querySelector(".att-save");
		expect(wrap).not.toBeNull();
		expect(wrap.querySelector("img.attachment-image")).not.toBeNull();
		const btn = screen.getByRole("button", { name: t("attachment.saveToStorage") });
		expect(btn.classList.contains("att-save__btn")).toBe(true);
		expect(btn.getAttribute("title")).toBe(t("attachment.saveToStorage"));
		expect(btn.textContent.trim()).toBe("");
		// Кнопка — сосед картинки, не внутри неё: клик по кнопке не открывает просмотр.
		expect(btn.closest("img")).toBeNull();
		expect(container.querySelector(".btn.btn--secondary")).toBeNull();
	});

	test("с клавиатуры: фокус доходит, Enter/клик сохраняет, повтор во время сохранения не дублирует", async () => {
		render(<AttachmentView attachment={image} origin={origin} onOpen={() => {}} />);
		const btn = screen.getByRole("button", { name: t("attachment.saveToStorage") });
		btn.focus();
		expect(document.activeElement).toBe(btn);
		fireEvent.click(btn);
		await waitFor(() => expect(btn.getAttribute("aria-busy")).toBe("true"));
		expect(btn.getAttribute("aria-label")).toBe(t("attachment.saving"));
		expect(btn.hasAttribute("disabled")).toBe(false);
		fireEvent.click(btn);
		expect(calls.copy).toBe(1);
		resolveCopy();
		await waitFor(() => expect(btn.getAttribute("aria-label")).toBe(t("attachment.savedToStorage")));
		expect(btn.getAttribute("aria-disabled")).toBe("true");
		expect(calls.entry).toBe(1);
		await waitFor(() => expect(calls.toasts).toEqual([t("attachment.savedToStorage")]));
		expect(document.activeElement).toBe(btn);
	});

	test("без origin — ни обёртки, ни кнопки; не картинка — прежняя строка-кнопка", () => {
		const { container, unmount } = render(<AttachmentView attachment={image} onOpen={() => {}} />);
		expect(container.querySelector(".att-save")).toBeNull();
		expect(screen.queryByRole("button", { name: t("attachment.saveToStorage") })).toBeNull();
		unmount();
		const file = { type: "file", name: "doc.pdf", mime: "application/pdf", size: 10, manifestDigest: "d" };
		const r = render(<AttachmentView attachment={file} origin={origin} />);
		expect(r.container.querySelector(".att-save")).toBeNull();
		expect(r.container.querySelector("button.btn.btn--secondary")).not.toBeNull();
	});
});
