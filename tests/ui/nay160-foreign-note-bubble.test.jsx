// NAY-160. Два чужих ролика — столбик замечаний в нейтральном пузыре,
// не колонки альбома. Подпись под ошибкой не курсив.
// NAY-164. Смешанная группа: открывшиеся файлы — альбом, чужой файл —
// отдельный информационный пузырь. Подпись сообщения одна, не под ошибкой.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render } from "@testing-library/preact";
import { registerUserServers, resetUserServers } from "../../src/domain/files/servers.js";
import { resetForeignDigestMemory } from "../../src/domain/files/foreign-blob.js";
import { setLocale } from "../../src/ui/signals/i18n.js";

const probe = vi.hoisted(() => ({
	// Сервер из дескриптора не ответил — ролик чужой. Свой сервер в списке — нет.
	foreign: async (_digest, servers) => {
		const list = Array.isArray(servers) ? servers : [];
		return list.length > 0 && !list.includes("https://files.isle.example");
	},
}));

vi.mock("../../src/domain/files/active-manifest-probe.js", () => ({
	activeManifestIsForeign: (...args) => probe.foreign(...args),
}));

const { default: MessageBubble } = await import("../../src/ui/components/message-bubble.jsx");

const ISLE = "https://files.isle.example";
const OLD = "https://blossom.test.example";
const PHRASE = "Файл лежит на другом сервере и поэтому недоступен.";

function video(digest, servers) {
	return {
		type: "video",
		name: `${digest.slice(0, 4)}.mp4`,
		mime: "video/mp4",
		size: 1200,
		manifestDigest: digest,
		servers,
	};
}

function image(digest, servers) {
	return {
		type: "image",
		name: `${digest.slice(0, 4)}.jpg`,
		mime: "image/jpeg",
		size: 800,
		manifestDigest: digest,
		servers,
	};
}

function message(attachments, text = "Два видоса") {
	return { msgId: `m-${attachments.map((a) => a.manifestDigest).join("-")}`, text, sentAt: 1700000000, senderPubkey: "me", attachments };
}

afterEach(() => {
	cleanup();
	resetUserServers();
	resetForeignDigestMemory();
});

describe("пузырь чужого файла", () => {
	test("два чужих ролика — замечания столбиком, пузырь нейтральный, подпись под ними", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		const view = render(
			<MessageBubble
				isOwn
				message={message([video("aa".repeat(32), [OLD]), video("bb".repeat(32), [OLD])])}
			/>,
		);
		await view.findAllByText(PHRASE, { exact: false });
		await vi.waitFor(() => {
			expect(view.container.querySelector(".message-bubble").classList.contains("message-bubble--note")).toBe(true);
		});
		const bubble = view.container.querySelector(".message-bubble");
		expect(bubble.classList.contains("message-bubble-own")).toBe(true);
		expect(view.container.querySelector(".bubble-media")).toBeNull();
		expect(view.container.querySelector(".bubble-tile")).toBeNull();
		const note = view.container.querySelector(".message-bubble-note");
		const rows = note.querySelectorAll(".foreign-file-note");
		expect(rows.length).toBe(2);
		expect(rows[0].textContent).toContain(PHRASE);
		expect(rows[1].textContent).toContain(PHRASE);
		const caption = view.container.querySelector(".bubble-caption");
		expect(caption.textContent).toContain("Два видоса");
		expect(note.compareDocumentPosition(caption) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(note.compareDocumentPosition(view.container.querySelector(".message-bubble-meta")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	test("в группе доступный ролик остаётся одной плиткой, чужой — отдельным пузырём", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		const view = render(
			<MessageBubble
				isOwn
				message={message([video("cc".repeat(32), [ISLE]), video("dd".repeat(32), [OLD])], "один доступен")}
			/>,
		);
		await view.findByText(PHRASE, { exact: false });
		const bubbles = view.container.querySelectorAll(".message-bubble");
		expect(bubbles.length).toBe(2);
		expect(bubbles[0].classList.contains("message-bubble--note")).toBe(false);
		expect(bubbles[1].classList.contains("message-bubble--note")).toBe(true);
		const media = bubbles[0].querySelector(".bubble-media");
		expect(media).not.toBeNull();
		expect(media.classList.contains("bubble-media--single")).toBe(true);
		expect(media.classList.contains("bubble-media--duo")).toBe(false);
		expect(media.querySelector(".foreign-file-note")).toBeNull();
		expect(media.querySelectorAll(".bubble-tile").length).toBe(1);
		const note = bubbles[1].querySelector(".message-bubble-note");
		expect(note.querySelectorAll(".foreign-file-note").length).toBe(1);
		expect(bubbles[1].querySelector(".bubble-caption")).toBeNull();
		expect(bubbles[0].querySelector(".bubble-caption").textContent).toContain("один доступен");
		expect(view.container.querySelectorAll(".bubble-caption").length).toBe(1);
		expect(view.container.querySelectorAll("[data-msg-id]").length).toBe(1);
	});

	test("два ролика и чужая картинка: ошибка про картинку отдельным пузырём, подпись одна", async () => {
		setLocale("ru");
		registerUserServers({ activeUrl: ISLE, urls: [ISLE] });
		const msg = message(
			[video("ee".repeat(32), [ISLE]), video("ff".repeat(32), [ISLE]), image("11".repeat(32), [OLD])],
			"Yea",
		);
		const view = render(<MessageBubble isOwn message={msg} />);
		await view.findByText("Не удалось загрузить картинку", { exact: false });
		const bubbles = view.container.querySelectorAll(".message-bubble");
		expect(bubbles.length).toBe(2);
		const album = bubbles[0];
		const note = bubbles[1];
		expect(album.classList.contains("message-bubble--note")).toBe(false);
		expect(note.classList.contains("message-bubble--note")).toBe(true);
		expect(album.querySelector(".bubble-media").classList.contains("bubble-media--duo")).toBe(true);
		expect(album.querySelectorAll(".bubble-tile").length).toBe(2);
		expect(album.querySelector(".foreign-file-note")).toBeNull();
		expect(album.querySelector(".bubble-caption").textContent).toContain("Yea");
		expect(note.querySelector(".bubble-caption")).toBeNull();
		expect(note.querySelector(".bubble-media")).toBeNull();
		expect(note.textContent).toContain(PHRASE);
		expect(note.textContent).not.toContain("видео");
		expect(view.container.querySelectorAll(".bubble-caption").length).toBe(1);
		expect(view.container.querySelector("[data-msg-id]")?.getAttribute("data-msg-id")).toBe(msg.msgId);
		expect(album.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	test("стили эскиза: нейтральный пузырь, курсив ошибки, подпись 600 и --step--1", () => {
		const css = readFileSync("src/styles/components/bubble.css", "utf8");
		expect(css).toMatch(/\.message-bubble--note\s*\{[^}]*background-color:\s*var\(--surface-raised\)/);
		expect(css).toMatch(/\.message-bubble--note\s*\{[^}]*border:\s*var\(--border-width\)\s+solid\s+var\(--border\)/);
		expect(css).toMatch(/\.foreign-file-note\s*\{[^}]*font-style:\s*italic/);
		expect(css).toMatch(/\.foreign-file-note\s*\{[^}]*font-size:\s*var\(--step--1\)/);
		expect(css).toMatch(/\.foreign-file-note\s*\{[^}]*color:\s*var\(--muted\)/);
		expect(css).toMatch(/\.message-bubble-note ~ \.bubble-caption\s*\{[^}]*margin-top:\s*var\(--space-2xs\)/);
		expect(css).toMatch(/\.message-bubble-note ~ \.bubble-caption\s*\{[^}]*font-weight:\s*var\(--weight-semibold\)/);
		expect(css).toMatch(/\.message-bubble-note ~ \.bubble-caption\s*\{[^}]*font-size:\s*var\(--step--1\)/);
		expect(css).toMatch(/\.message-bubble-note ~ \.bubble-caption\s*\{[^}]*color:\s*var\(--fg\)/);
		expect(css).toMatch(/\.message-bubble-note ~ \.bubble-caption\s*\{[^}]*font-style:\s*normal/);
	});
});
