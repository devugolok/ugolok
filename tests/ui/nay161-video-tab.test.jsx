// NAY-161. Вкладка «Видео» и лента решают одинаково. Сервер из дескриптора
// отдал манифест — плитка и в ленте, и во вкладке. Не отдал — фраза, без
// кнопки воспроизведения.
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render } from "@testing-library/preact";
import { registerUserServers, resetUserServers } from "../../src/domain/files/servers.js";
import { resetForeignDigestMemory } from "../../src/domain/files/foreign-blob.js";
import { setLocale } from "../../src/ui/signals/i18n.js";

const probe = vi.hoisted(() => ({
	foreign: async () => false,
}));

vi.mock("../../src/domain/files/active-manifest-probe.js", () => ({
	activeManifestIsForeign: (...args) => probe.foreign(...args),
}));

vi.mock("../../src/domain/files/background-download.js", () => ({
	enqueueBackgroundDownloads: () => {},
}));

const { default: MessageBubble } = await import("../../src/ui/components/message-bubble.jsx");
const { default: AttachmentSlices } = await import("../../src/ui/components/media/attachment-slices.jsx");

const ISLE = "https://files.isle.example";
const OLD = "https://blossom.test.example";
const PHRASE = "Файл лежит на другом сервере и поэтому недоступен.";
const DIGEST = "c3".repeat(32);

function video() {
	return {
		type: "video",
		name: "clip.mp4",
		mime: "video/mp4",
		size: 15_300_000,
		manifestDigest: DIGEST,
		servers: [OLD],
	};
}

function message() {
	return { msgId: "m-clip", text: "ролик", sentAt: 1700000000, senderPubkey: "me", attachments: [video()] };
}

afterEach(() => {
	cleanup();
	resetUserServers();
	resetForeignDigestMemory();
	probe.foreign = async () => false;
});

describe("ролик с сервера из дескриптора", () => {
	test("лента показывает плитку, а не фразу, если файл открывается", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		probe.foreign = async () => false;
		const view = render(<MessageBubble isOwn message={message()} />);
		const tile = await view.findByRole("button", { name: /clip\.mp4/ });
		expect(tile.classList.contains("bubble-tile--video")).toBe(true);
		expect(view.container.querySelector(".foreign-file-note")).toBeNull();
		expect(view.container.querySelector(".message-bubble").classList.contains("message-bubble--note")).toBe(false);
	});

	test("вкладка «Видео» не даёт играть ролик, который открыть нельзя", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		probe.foreign = async () => true;
		const onOpen = vi.fn();
		const view = render(
			<AttachmentSlices
				items={[{ message: message(), attachment: video() }]}
				typeFilter="video"
				onSelectType={() => {}}
				layout="grid"
				onLayoutChange={() => {}}
				onOpenItem={onOpen}
			/>,
		);
		expect(await view.findByText(PHRASE, { exact: false })).toBeTruthy();
		expect(view.container.querySelector("button.tile")).toBeNull();
		expect(onOpen).not.toHaveBeenCalled();
	});

	test("вкладка «Видео» открывает ролик, если манифест доступен", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		probe.foreign = async () => false;
		const onOpen = vi.fn();
		const view = render(
			<AttachmentSlices
				items={[{ message: message(), attachment: video() }]}
				typeFilter="video"
				onSelectType={() => {}}
				layout="grid"
				onLayoutChange={() => {}}
				onOpenItem={onOpen}
			/>,
		);
		const tile = await view.findByRole("button", { name: /clip\.mp4/ });
		tile.click();
		expect(onOpen).toHaveBeenCalledTimes(1);
		expect(view.container.querySelector(".foreign-file-note")).toBeNull();
	});
});
