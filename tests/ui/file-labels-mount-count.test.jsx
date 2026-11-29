import { describe, test, expect, beforeEach } from "vitest";
import { render } from "@testing-library/preact";
import { act } from "preact/test-utils";
import { FileSizeCell, FileMetaLabel } from "../../src/ui/screens/files/file-labels.jsx";
import { activeMounts, mountProjections } from "../../src/ui/signals/mounts.js";
import { createInitialState, applyOp, project, ROOT_ID } from "../../src/domain/files/tree.js";
import { createFolder } from "../../src/domain/files/ops.js";

// Живой прогон 0.0.27 (прод): в «Моих файлах» у полученной папки «от naysy» стояло «0 элементов», а во
// вкладке «Общие → Мне» — верное число. Счётчик берётся из проекции доли и обновляется сам.
function shareProjection(n) {
	let S = createInitialState();
	for (let i = 0; i < n; i++) S = applyOp(S, createFolder(S, ROOT_ID, `f${i}`, `n-f${i}`, { counter: i + 1, deviceId: "d" }));
	return project(S);
}

describe("число объектов у папки-ссылки на полученную долю", () => {
	const entry = { id: "n-mount", kind: "dir", displayName: "Home assistant 2" };
	beforeEach(() => {
		activeMounts.value = [{ mountId: "n-mount", ownerPubkey: "aa".repeat(32), rootId: "r", currentVersion: 1, sharedAt: null }];
		mountProjections.value = new Map([["n-mount", shareProjection(1)]]);
	});

	test("ячейка «Размер» и подпись показывают объекты доли и обновляются по новой проекции", async () => {
		const { container } = render(
			<div>
				<FileSizeCell entry={entry} size={null} />
				<FileMetaLabel entry={entry} ownerPubkey={"bb".repeat(32)} class="meta" />
			</div>,
		);
		const texts = () => [...container.querySelectorAll("small")].map((el) => el.textContent);
		expect(texts().every((s) => /1/.test(s))).toBe(true);
		expect(texts().some((s) => /^0(\s|$)/.test(s))).toBe(false);
		await act(() => {
			mountProjections.value = new Map([["n-mount", shareProjection(2)]]);
		});
		expect(texts().every((s) => /2/.test(s))).toBe(true);
	});

	test("проекции ещё нет — числа нет (а не «0»)", () => {
		mountProjections.value = new Map();
		const { container } = render(<FileSizeCell entry={entry} size={null} />);
		expect(container.textContent).toBe("");
		const meta = render(<FileMetaLabel entry={entry} ownerPubkey={"bb".repeat(32)} class="meta" />);
		expect(meta.container.querySelector("small")).toBeNull();
	});
});
