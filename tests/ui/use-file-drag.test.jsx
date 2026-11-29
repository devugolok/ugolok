import { describe, test, expect } from "vitest";
import { dragIdsFor, canDropInto } from "../../src/ui/screens/files/use-file-drag.js";
import { createInitialState, applyOp, ROOT_ID } from "../../src/domain/files/tree.js";
import { createFolder } from "../../src/domain/files/ops.js";

// Перетаскивание в «Файлах» — то же правило, что было внутри index.jsx до разбиения.
let n = 0;
const label = () => ({ counter: ++n, deviceId: "d" });
function tree() {
	let S = createInitialState();
	S = applyOp(S, createFolder(S, ROOT_ID, "A", "a", label()));
	S = applyOp(S, createFolder(S, "a", "A1", "a1", label()));
	S = applyOp(S, createFolder(S, ROOT_ID, "B", "b", label()));
	return S;
}

describe("перетаскивание строк в папки", () => {
	test("тащим всё выделение, если строка в нём и выделено больше одной; иначе только строку", () => {
		expect(dragIdsFor(new Set(["a", "b"]), "a")).toEqual(["a", "b"]);
		expect(dragIdsFor(new Set(["a"]), "a")).toEqual(["a"]);
		expect(dragIdsFor(new Set(["a", "b"]), "c")).toEqual(["c"]);
	});

	test("нельзя бросить в саму себя и внутрь своего поддерева; в соседнюю — можно", () => {
		const S = tree();
		expect(canDropInto(S, null, "b")).toBe(false);
		expect(canDropInto(S, ["a"], "a")).toBe(false);
		expect(canDropInto(S, ["a"], "a1")).toBe(false);
		expect(canDropInto(S, ["a"], "b")).toBe(true);
		expect(canDropInto(S, ["a1", "b"], "a")).toBe(true);
	});
});
