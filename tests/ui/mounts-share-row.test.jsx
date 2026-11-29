import { describe, test, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, act, cleanup, within } from "@testing-library/preact";
import MountsView from "../../src/ui/components/mounts-view.jsx";
import { mountProjections } from "../../src/ui/signals/mounts.js";
import { currentUser } from "../../src/ui/signals/auth.js";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { ROOT_ID } from "../../src/domain/files/tree.js";

const MOUNT = "mount-1";

function projectWith(entries) {
	const nodes = new Map();
	const ids = [];
	for (const entry of entries) {
		ids.push(entry.id);
		const { id, ...rest } = entry;
		nodes.set(id, rest);
	}
	mountProjections.value = new Map([[MOUNT, { nodes, children: new Map([[ROOT_ID, ids]]) }]]);
}

describe("строка файла в полученной папке", () => {
	afterEach(() => {
		cleanup();
		mountProjections.value = new Map();
		currentUser.value = null;
	});

	test("подпись «Сохранить» под именем, картинка — кнопка, у файла есть «Скачать»", async () => {
		setLocale("ru");
		currentUser.value = { id: "owner" };
		projectWith([
			{ id: "pic", kind: "file", displayName: "photo.jpg", blob: "digest-pic" },
			{ id: "folder", kind: "dir", displayName: "Вложенная" },
		]);
		const save = vi.fn();
		render(<MountsView openMountId={MOUNT} mountFolderId={ROOT_ID} setMountFolderId={() => {}} closeMountView={() => {}} handleSaveToOwn={save} saveProgress={null} />);

		const saveButtons = screen.getAllByRole("button", { name: t("files.saveToOwnButton") });
		expect(saveButtons).toHaveLength(2);
		for (const button of saveButtons) expect(button.closest(".file-row-save")).not.toBeNull();
		expect(screen.getByRole("button", { name: t("attachment.download") }).closest(".file-table__actions")).toBeNull();

		const openPicture = screen.getByRole("button", { name: `${t("files.openButton")}: photo.jpg` });
		expect(openPicture.closest(".file-table__icon")).not.toBeNull();
		await act(async () => {
			fireEvent.click(openPicture);
		});
		expect((await screen.findByRole("alert")).textContent).toContain(t("chat.window.fileKeyNotFoundError"));

		const photoRow = screen.getByRole("button", { name: `${t("files.openButton")}: photo.jpg` }).closest("tr");
		fireEvent.click(within(photoRow).getByRole("button", { name: t("files.saveToOwnButton") }));
		expect(save).toHaveBeenCalledWith(MOUNT, "pic");
		expect(within(photoRow).getByRole("button", { name: t("attachment.download") })).toBeTruthy();
		const folderRow = screen.getByRole("button", { name: `${t("files.openButton")}: Вложенная` }).closest("tr");
		expect(within(folderRow).queryByRole("button", { name: t("attachment.download") })).toBeNull();
	});
});
