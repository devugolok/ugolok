// Поле подписи на экране отправки вложения и подпись под файлом в пузыре.
import { describe, test, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/preact";

vi.mock("../../src/domain/files/content-cache.js", () => ({ getOrDownloadMessageAttachment: () => new Promise(() => {}) }));
vi.mock("../../src/domain/media/image-preview.js", () => ({ resolveImagePreviewUrl: () => new Promise(() => {}) }));
vi.mock("../../src/domain/media/attachment-preview-resolver.js", () => ({ resolveAttachmentPreviewUrl: () => Promise.resolve(null) }));
vi.mock("../../src/domain/media/plaintext-cache.js", () => ({ getPreviewUrl: () => null, getPlaintextBytes: () => undefined }));

const { default: AttachmentTray } = await import("../../src/ui/components/media/attachment-tray.jsx");
const { default: MessageBubble } = await import("../../src/ui/components/message-bubble.jsx");
const { setLocale, t } = await import("../../src/ui/signals/i18n.js");

const photo = { id: "1", type: "image", name: "sunset.jpg", mime: "image/jpeg", file: null };
const fileAtt = { type: "file", name: "notes.pdf", mime: "application/pdf", size: 1200, manifestDigest: "abc" };

afterEach(cleanup);

describe("подпись к вложению", () => {
	test("поля нет, пока файл не выбран, и нет, если экран сам не просит подпись", () => {
		setLocale("ru");
		const { rerender } = render(<AttachmentTray items={[]} errors={[]} onRemove={() => {}} caption="" onCaptionChange={() => {}} />);
		expect(screen.queryByRole("textbox", { name: t("attachment.captionLabel") })).toBeNull();

		rerender(<AttachmentTray items={[photo]} errors={[]} onRemove={() => {}} />);
		expect(screen.queryByRole("textbox", { name: t("attachment.captionLabel") })).toBeNull();
	});

	test("после выбора файла есть поле, пустая подпись допустима, ввод уходит в текст сообщения", () => {
		setLocale("ru");
		const onCaptionChange = vi.fn();
		render(<AttachmentTray items={[photo]} errors={[]} onRemove={() => {}} caption="" onCaptionChange={onCaptionChange} captionMaxLength={100} />);
		const field = screen.getByRole("textbox", { name: t("attachment.captionLabel") });
		expect(field.value).toBe("");
		fireEvent.input(field, { target: { value: "смотри закат" } });
		expect(onCaptionChange).toHaveBeenCalledWith("смотри закат");
	});

	test("в пузыре подпись стоит под файлом и видна, без вложения текста подписи нет", () => {
		setLocale("ru");
		const withFile = render(
			<MessageBubble
				message={{ msgId: "m1", text: "смотри закат", attachments: [fileAtt], sentAt: 1700000000, senderPubkey: "a" }}
				isOwn={false}
			/>,
		);
		const caption = withFile.container.querySelector(".bubble-caption");
		const chip = withFile.container.querySelector(".bubble-filechip");
		expect(caption?.textContent).toContain("смотри закат");
		expect(chip).not.toBeNull();
		expect(chip.compareDocumentPosition(caption) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		withFile.unmount();

		const plain = render(<MessageBubble message={{ msgId: "m2", text: "просто текст", sentAt: 1700000000, senderPubkey: "a" }} isOwn={false} />);
		expect(plain.container.querySelector(".bubble-caption")).toBeNull();
		expect(plain.container.textContent).toContain("просто текст");
	});
});
