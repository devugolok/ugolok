import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, act } from "@testing-library/preact";

// Загрузка файлов с экрана «Файлы» (хук use-file-upload.js, вынесен из screens/files/index.jsx):
// строки прогресса, запись в дерево только успешных, сводка ошибок, отмена без ошибки.
const h = vi.hoisted(() => ({ outcomes: [], entries: [], remembered: [], journal: [] }));

vi.mock("../../src/domain/files/stream-upload.js", () => ({
	putFilesStreaming: vi.fn(async (jobs, { onJobDone, onJobError, runJob, signal }) => {
		expect(typeof runJob).toBe("function"); // загрузка идёт через автоповтор
		await Promise.resolve();
		jobs.forEach((job, i) => {
			const o = h.outcomes[i];
			if (o === "ok") onJobDone(i, { manifest: { size: 1 }, manifestDigest: `m${i}`, fileKey: new Uint8Array(32), blobs: [] });
			else if (o === "abort" || signal?.aborted) onJobError(i, new DOMException("cancel", "AbortError"));
			else onJobError(i, new Error("network"));
		});
	}),
}));
vi.mock("../../src/ui/signals/files.js", async () => {
	const { signal } = await import("@preact/signals");
	return { currentFolderId: signal("root"), createFileEntry: vi.fn(async (name, digest) => void h.entries.push([name, digest])) };
});
vi.mock("../../src/domain/uploads/journal.js", () => ({ recordBlobs: vi.fn(async (blobs, meta) => void h.journal.push(meta.name)) }));
vi.mock("../../src/domain/files/store.js", () => ({ putCachedManifest: vi.fn(async () => {}) }));
vi.mock("../../src/ui/signals/uploads.js", () => ({ refreshFreed: vi.fn() }));
vi.mock("../../src/domain/files/local-originals.js", () => ({ rememberLocalOriginal: vi.fn((digest, file) => void h.remembered.push([digest, file.name])) }));
vi.mock("../../src/domain/uploads/resilient-upload.js", () => ({ uploadFileResilient: vi.fn() }));
vi.mock("../../src/domain/files/servers.js", () => ({ uploadTarget: () => "https://blossom.test" }));

import { useFileUpload } from "../../src/ui/screens/files/use-file-upload.js";
import { t } from "../../src/ui/signals/i18n.js";

let api;
function Harness() {
	api = useFileUpload("aa".repeat(32));
	return (
		<div>
			<span data-testid="rows">{api.uploadFiles ? api.uploadFiles.map((f) => `${f.name}:${f.status}`).join(",") : "none"}</span>
			<span data-testid="error">{api.uploadError}</span>
		</div>
	);
}

const fileList = (...names) => names.map((n) => new File([new Uint8Array(3)], n, { type: "text/plain", lastModified: 1 }));
const changeEvent = (files) => ({ target: { files, value: "C:\\fake" } });

beforeEach(() => {
	h.outcomes = [];
	h.entries = [];
	h.remembered = [];
	h.journal = [];
});

describe("загрузка файлов на экране «Файлы»", () => {
	test("строки на время загрузки; в дерево попадают успешные по порядку; ошибка — в сводке", async () => {
		h.outcomes = ["ok", "fail", "ok"];
		const view = render(<Harness />);
		const e = changeEvent(fileList("a.txt", "b.txt", "c.txt"));
		let done;
		act(() => {
			done = api.handleFilesSelected(e);
		});
		expect(e.target.value).toBe(""); // повторный выбор того же файла снова даст onChange
		expect(view.getByTestId("rows").textContent).toBe("a.txt:active,b.txt:active,c.txt:active");
		await act(() => done);
		expect(h.entries).toEqual([
			["a.txt", "m0"],
			["c.txt", "m2"],
		]);
		expect(h.remembered).toEqual([
			["m0", "a.txt"],
			["m2", "c.txt"],
		]);
		expect(h.journal).toEqual(["a.txt", "c.txt"]);
		expect(view.getByTestId("rows").textContent).toBe("none");
		expect(view.getByTestId("error").textContent).toBe(t("files.uploadFailedReason", { name: "b.txt", reason: "network" }));
	});

	test("отмена — без сообщения об ошибке", async () => {
		h.outcomes = ["abort"];
		const view = render(<Harness />);
		let done;
		act(() => {
			done = api.handleFilesSelected(changeEvent(fileList("big.mov")));
		});
		act(() => api.cancelUpload());
		await act(() => done);
		expect(view.getByTestId("error").textContent).toBe("");
		expect(h.entries).toEqual([]);
	});

	test("пустой выбор ничего не начинает", async () => {
		const view = render(<Harness />);
		await act(() => api.handleFilesSelected(changeEvent([])));
		expect(view.getByTestId("rows").textContent).toBe("none");
	});
});
