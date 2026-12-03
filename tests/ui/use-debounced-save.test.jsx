import { describe, test, expect, vi } from "vitest";
import { render } from "@testing-library/preact";
import { readFileSync } from "node:fs";
import { useDebouncedSave, createDebouncedSaver } from "../../src/ui/hooks/use-debounced-save.js";

// Черновик чата: набранное менее чем за секунду до «Назад»/перехода в другой чат пропадало
// (таймер снимался при размонтировании). Теперь отложенное сохранение выполняется при уходе.
describe("отложенное сохранение черновика", () => {
	test("новое сохранение заменяет отложенное; по таймеру — один вызов с последним значением", () => {
		vi.useFakeTimers();
		const saved = [];
		const s = createDebouncedSaver(1000);
		s.schedule(() => saved.push("пр"));
		s.schedule(() => saved.push("привет"));
		vi.advanceTimersByTime(999);
		expect(saved).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(saved).toEqual(["привет"]);
		expect(s.isPending()).toBe(false);
	});

	test("cancel — отложенное забыто (сообщение уже отправлено)", () => {
		vi.useFakeTimers();
		const saved = [];
		const s = createDebouncedSaver(1000);
		s.schedule(() => saved.push("x"));
		s.cancel();
		vi.advanceTimersByTime(5000);
		expect(saved).toEqual([]);
	});

	test("размонтирование компонента сохраняет отложенное сразу, а не теряет его", () => {
		vi.useFakeTimers();
		const saved = [];
		let api;
		function Box() {
			api = useDebouncedSave(1000);
			return null;
		}
		const view = render(<Box />);
		api.schedule(() => saved.push("последние буквы"));
		view.unmount();
		expect(saved).toEqual(["последние буквы"]);
		vi.advanceTimersByTime(5000);
		expect(saved).toEqual(["последние буквы"], "второй раз по таймеру не сохраняется");
	});

	test("окно чата — свой экземпляр на каждый чат (key) и сохраняет черновик при уходе", () => {
		const index = readFileSync("src/ui/screens/chat/index.jsx", "utf8");
		expect(index).toMatch(/<ChatWindow key=\{place\.value\.id\}/);
		const win = readFileSync("src/ui/screens/chat/use-chat-draft.js", "utf8");
		expect(win).toMatch(/return \(\) => draftSave\.flush\(\);/);
		expect(win).not.toMatch(/draftTimerRef/);
	});
});
