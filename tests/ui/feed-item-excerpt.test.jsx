// Карточка записи в ленте канала: выдержка из Markdown — список построчно с «•»,
// без остатков разметки, обрезка по строкам (.truncate + --lines), не одной строкой.
import { describe, test, expect, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/preact";
import FeedItem, { feedText } from "../../src/ui/components/feed-item.jsx";

const post = (over) => ({ id: "p", text: "", title: "", linkUrl: "", done: null, dueAt: null, tags: [], attachments: [], createdAt: 1_700_000_000, ...over });

afterEach(cleanup);

describe("feedText", () => {
	test("заголовок поста становится title, список — строками выдержки", () => {
		const r = feedText(post({ text: "# Поездка\n\n- билеты\n- отель\n\n```\nкод\n```" }));
		expect(r).toEqual({ title: "Поездка", excerpt: "• билеты\n• отель", synthetic: false });
	});
	test("короткий первый абзац с продолжением — title", () => {
		expect(feedText(post({ text: "Итоги\n\n1. раз\n2. два" }))).toEqual({ title: "Итоги", excerpt: "1. раз\n2. два", synthetic: false });
	});
	test("одиночный список — синтетический заголовок, а не пункт-заголовок", () => {
		const r = feedText(post({ text: "- a\n- b" }));
		expect(r).toEqual({ title: "• a\n• b", excerpt: "", synthetic: true });
	});
	test("статья: title поста, выдержка без картинок и att-ссылок", () => {
		const r = feedText(post({ title: "Статья", text: "![](att:x)\n\nТекст **жирный**" }));
		expect(r).toEqual({ title: "Статья", excerpt: "Текст жирный", synthetic: false });
	});
});

describe("FeedItem", () => {
	test("выдержка обрезается по строкам и хранит переносы", () => {
		const { container } = render(<FeedItem post={post({ text: "Список\n\n- один\n- два\n- три\n- четыре" })} onOpen={() => {}} />);
		const ex = container.querySelector(".feed-excerpt");
		expect(ex.classList.contains("truncate")).toBe(true);
		expect(ex.style.getPropertyValue("--lines")).toBe("3");
		expect(ex.textContent).toBe("• один\n• два\n• три\n• четыре");
		expect(container.querySelector("h3.feed-title").textContent).toBe("Список");
	});
});
