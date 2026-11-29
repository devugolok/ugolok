// MarkdownView разбирает текст только при смене текста/профиля; проверки текста поста.
import { describe, test, expect, vi, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/preact";

const parsed = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../src/core/markdown/parse.js", async (importOriginal) => {
	const real = await importOriginal();
	return {
		parseRich: (s) => (parsed.count++, real.parseRich(s)),
		parseLite: (s) => (parsed.count++, real.parseLite(s)),
	};
});
const { default: MarkdownView } = await import("../../src/ui/components/markdown-view.jsx");
const { postTextProblems } = await import("../../src/ui/components/channel-shared.jsx");

afterEach(() => {
	cleanup();
	parsed.count = 0;
});

describe("MarkdownView: разбор по смене текста", () => {
	test("перерисовка с тем же текстом не разбирает заново; новый текст или профиль — разбирает", () => {
		const { rerender, container } = render(<MarkdownView source="**а**" profile="lite" />);
		expect(container.querySelector("strong").textContent).toBe("а");
		rerender(<MarkdownView source="**а**" profile="lite" />);
		rerender(<MarkdownView source="**а**" profile="lite" />);
		expect(parsed.count).toBe(1);
		rerender(<MarkdownView source="*б*" profile="lite" />);
		expect(container.querySelector("em").textContent).toBe("б");
		rerender(<MarkdownView source="*б*" profile="rich" />);
		expect(parsed.count).toBe(3);
	});
});

describe("проверки текста поста", () => {
	test("пусто: нет ни текста, ни вложений; одно вложение без текста — уже пост", () => {
		expect(postTextProblems("").emptyPost).toBe(true);
		expect(postTextProblems("", { extraAttachments: 1 }).emptyPost).toBe(false);
		expect(postTextProblems("", { attachments: [{}] }).emptyPost).toBe(false);
		expect(postTextProblems("x").emptyPost).toBe(false);
	});

	test("40 000 видимых знаков — предел; разметка в видимую длину не входит", () => {
		const latin = "a".repeat(40000);
		expect(postTextProblems(latin)).toMatchObject({ plainTooLong: false, tooLarge: false });
		expect(postTextProblems(latin + "b").plainTooLong).toBe(true);
		expect(postTextProblems("**" + "a".repeat(39990) + "**").plainTooLong).toBe(false);
	});

	test("relay 256 КБ: 40 000 знаков кириллицей и иероглифами влезают; упереться в размер можно только вложениями", () => {
		for (const ch of ["ж", "字"]) {
			const r = postTextProblems(ch.repeat(40000), { extraAttachments: 2 });
			expect(r).toMatchObject({ plainTooLong: false, tooLarge: false });
			expect(r.fill).toBeCloseTo(1, 1);
		}
		const r = postTextProblems("ж".repeat(40000), { extraAttachments: 300 });
		expect(r.tooLarge).toBe(true);
		expect(r.fill).toBeGreaterThan(1);
	});

	test("заполненность — по худшему из двух пределов", () => {
		expect(postTextProblems("a".repeat(32000)).fill).toBeCloseTo(0.8, 1);
		expect(postTextProblems("коротко").fill).toBeLessThan(0.05);
	});
});
