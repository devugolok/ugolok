// NAY-165. Два ролика и картинка из одной пачки. Если картинку можно открыть
// с сервера из дескриптора — она в ленте, без фразы про другой сервер.
// Если открыть нельзя — фраза про картинку, не внутри плиток роликов.
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render } from "@testing-library/preact";
import { registerUserServers, resetUserServers } from "../../src/domain/files/servers.js";
import { resetForeignDigestMemory } from "../../src/domain/files/foreign-blob.js";
import { clearPlaintextCache, putPlaintextBytes } from "../../src/domain/media/plaintext-cache.js";
import { setLocale } from "../../src/ui/signals/i18n.js";

const probe = vi.hoisted(() => ({
	foreign: async () => false,
	calls: [],
}));

vi.mock("../../src/domain/files/active-manifest-probe.js", () => ({
	activeManifestIsForeign: (...args) => {
		probe.calls.push(args[0]);
		return probe.foreign(...args);
	},
}));

vi.mock("../../src/domain/files/background-download.js", () => ({
	enqueueBackgroundDownloads: () => {},
}));

vi.mock("../../src/domain/files/content-cache.js", () => ({
	getOrDownloadMessageAttachment: () => new Promise(() => {}),
}));

vi.mock("../../src/domain/media/image-preview.js", () => ({
	resolveImagePreviewUrl: () => Promise.resolve({ url: "blob:nay165" }),
}));

vi.mock("../../src/domain/media/attachment-preview-resolver.js", () => ({
	resolveAttachmentPreviewUrl: () => Promise.resolve(null),
}));

const { default: MessageBubble } = await import("../../src/ui/components/message-bubble.jsx");
const { default: AttachmentSlices } = await import("../../src/ui/components/media/attachment-slices.jsx");

const ISLE = "https://files.isle.example";
const OLD = "https://blossom.test.example";
const PHRASE = "Файл лежит на другом сервере и поэтому недоступен.";
const IMAGE = "11".repeat(32);

function video(digest, servers = [ISLE]) {
	return { type: "video", name: `${digest.slice(0, 4)}.mp4`, mime: "video/mp4", size: 3_300_000, manifestDigest: digest, servers };
}

function image(servers = [OLD]) {
	return { type: "image", name: "shot.jpg", mime: "image/jpeg", size: 800_000, manifestDigest: IMAGE, servers };
}

function message(attachments, text = "Yea") {
	return { msgId: "m-yea", text, sentAt: 1700000000, senderPubkey: "me", attachments };
}

afterEach(() => {
	cleanup();
	resetUserServers();
	resetForeignDigestMemory();
	clearPlaintextCache();
	probe.foreign = async () => false;
	probe.calls = [];
});

describe("картинка из той же пачки, что ролики", () => {
	test("манифест открывается — картинка в ленте, фразы нет", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		probe.foreign = async () => false;
		const view = render(
			<MessageBubble isOwn message={message([video("ee".repeat(32)), video("ff".repeat(32)), image()])} />,
		);
		await vi.waitFor(() => {
			expect(probe.calls).toContain(IMAGE);
			expect(view.container.querySelector(".bubble-tile--image")).not.toBeNull();
		});
		expect(view.container.querySelectorAll(".bubble-tile--video").length).toBe(2);
		expect(view.container.querySelector(".foreign-file-note")).toBeNull();
		expect(view.container.textContent).not.toContain(PHRASE);
		expect(view.container.querySelector(".bubble-caption").textContent).toContain("Yea");
	});

	test("открыть нельзя — фраза про картинку вне плиток роликов", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		probe.foreign = async (digest) => digest === IMAGE;
		const view = render(
			<MessageBubble isOwn message={message([video("ee".repeat(32)), video("ff".repeat(32)), image()])} />,
		);
		await view.findByText("Не удалось загрузить картинку", { exact: false });
		const media = view.container.querySelector(".bubble-media");
		expect(media.querySelectorAll(".bubble-tile--video").length).toBe(2);
		expect(media.querySelector(".bubble-tile--image")).toBeNull();
		expect(media.querySelector(".foreign-file-note")).toBeNull();
		const note = view.container.querySelector(".message-bubble-note");
		expect(note.textContent).toContain(PHRASE);
		expect(note.textContent).toContain("картинку");
		expect(note.textContent).not.toContain("видео");
		expect(view.container.querySelector(".bubble-caption").textContent).toContain("Yea");
	});

	test("локальная копия показывается без зонда и без фразы", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		putPlaintextBytes(IMAGE, new Uint8Array([1, 2, 3]), "image/jpeg");
		probe.foreign = async () => true;
		const view = render(<MessageBubble isOwn message={message([image()])} />);
		await vi.waitFor(() => {
			expect(view.container.querySelector(".bubble-tile--image img.attachment-image")).not.toBeNull();
		});
		expect(probe.calls).not.toContain(IMAGE);
		expect(view.container.querySelector(".foreign-file-note")).toBeNull();
	});

	test("вкладка «Изображения»: открывается — плитка, нет — фраза", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		const item = { message: message([image()]), attachment: image() };
		probe.foreign = async () => false;
		const open = render(
			<AttachmentSlices items={[item]} typeFilter="image" onSelectType={() => {}} layout="grid" onLayoutChange={() => {}} onOpenItem={() => {}} />,
		);
		expect(await open.findByRole("button", { name: /shot\.jpg/ })).toBeTruthy();
		expect(open.container.querySelector(".foreign-file-note")).toBeNull();
		open.unmount();

		probe.calls = [];
		probe.foreign = async () => true;
		const closed = render(
			<AttachmentSlices items={[item]} typeFilter="image" onSelectType={() => {}} layout="grid" onLayoutChange={() => {}} onOpenItem={() => {}} />,
		);
		expect(await closed.findByText(PHRASE, { exact: false })).toBeTruthy();
		expect(closed.container.querySelector("button.tile")).toBeNull();
		expect(closed.container.textContent).toContain("картинку");
	});
});
