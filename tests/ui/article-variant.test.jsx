// MarkdownView variant="article": текст поста — .article, остальное (комментарии, чат) — .md-view.
import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/preact";
import MarkdownView from "../../src/ui/components/markdown-view.jsx";

afterEach(cleanup);

describe("MarkdownView variant", () => {
	it("по умолчанию — компактная .md-view", () => {
		const { container } = render(<MarkdownView source="текст" profile="rich" />);
		expect(container.firstElementChild.className).toBe("md-view prose");
	});
	it("article — типографика статьи без .md-view", () => {
		const { container } = render(<MarkdownView source={"# Заголовок\n\nабзац\n\n- раз\n- два"} profile="rich" variant="article" />);
		const root = container.firstElementChild;
		expect(root.className).toBe("article prose");
		expect(root.querySelector("h1")).not.toBeNull();
		expect(root.querySelectorAll(":scope > ul > li").length).toBe(2);
	});
});
