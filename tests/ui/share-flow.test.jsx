// Выдача доступа к папке целиком (screens/files/use-share-flow.js + share-flow-dialogs.jsx):
// открыть «Поделиться», выбрать людей, отправить; ошибка оставляет диалог открытым; лист «Доступ»
// спрашивает подтверждение перед «убрать» и «закрыть всем». Сеть и хранилище подменены.
import { describe, test, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/preact";
import { act } from "preact/test-utils";

vi.mock("../../src/ui/signals/transport.js", () => ({ publish: vi.fn() }));
vi.mock("../../src/ui/signals/shares.js", async () => {
	const { signal } = await import("@preact/signals");
	return {
		shareGrantees: signal(new Map()),
		shareFolder: vi.fn(),
		resyncShareFolder: vi.fn(),
		revokeAccess: vi.fn(),
		closeAccessForAll: vi.fn(),
	};
});

import { useShareFlow } from "../../src/ui/screens/files/use-share-flow.js";
import ShareFlowDialogs from "../../src/ui/screens/files/share-flow-dialogs.jsx";
import { shareGrantees, shareFolder, revokeAccess, closeAccessForAll } from "../../src/ui/signals/shares.js";
import { publish } from "../../src/ui/signals/transport.js";
import { contacts, profiles } from "../../src/ui/signals/contacts.js";
import { t } from "../../src/ui/signals/i18n.js";

const OWNER = "f".repeat(64);
const ANNA = "a".repeat(64);
const BORIS = "b".repeat(64);
const FOLDER = "folder-1";

function Host() {
	const share = useShareFlow(OWNER);
	return (
		<>
			<button type="button" onClick={() => share.openShareDialog(FOLDER)}>
				open share
			</button>
			<button type="button" onClick={() => share.openAccessPanel(FOLDER)}>
				open access
			</button>
			<ShareFlowDialogs flow={share} />
		</>
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	contacts.value = [ANNA, BORIS];
	profiles.value = { [ANNA]: { name: "Anna" }, [BORIS]: { name: "Boris" } };
	shareGrantees.value = new Map();
});

const click = (el) => act(() => fireEvent.click(el));

describe("выдача доступа к папке", () => {
	test("выбрал Анну → «Поделиться»: уходит папка и Анна, диалог закрывается", async () => {
		shareFolder.mockResolvedValue(undefined);
		render(<Host />);
		expect(screen.queryByRole("dialog")).toBeNull();
		await click(screen.getByText("open share"));
		await click(screen.getByLabelText("Anna"));
		await click(screen.getByRole("button", { name: t("files.shareButton") }));
		expect(shareFolder).toHaveBeenCalledTimes(1);
		const [owner, , , nodeId, pubkeys] = shareFolder.mock.calls[0];
		expect([owner, nodeId, pubkeys]).toEqual([OWNER, FOLDER, [ANNA]]);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	test("отказ: диалог остаётся, причина видна, выбор не потерян", async () => {
		shareFolder.mockResolvedValue(new Error("boom"));
		render(<Host />);
		await click(screen.getByText("open share"));
		await click(screen.getByLabelText("Boris"));
		await click(screen.getByRole("button", { name: t("files.shareButton") }));
		await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
		expect(screen.getByRole("dialog")).toBeTruthy();
		expect(screen.getByLabelText("Boris").checked).toBe(true);
		expect(screen.getByRole("button", { name: t("files.shareButton") }).disabled).toBe(false);
	});

	test("повторное открытие начинает с чистого выбора и без старой ошибки", async () => {
		shareFolder.mockRejectedValue(new Error("offline"));
		render(<Host />);
		await click(screen.getByText("open share"));
		await click(screen.getByLabelText("Anna"));
		await click(screen.getByRole("button", { name: t("files.shareButton") }));
		await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
		await click(screen.getByRole("button", { name: t("common.cancel") }));
		await click(screen.getByText("open share"));
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByLabelText("Anna").checked).toBe(false);
	});

	test("лист «Доступ»: «закрыть всем» без подтверждения ничего не делает, с подтверждением — закрывает", async () => {
		shareGrantees.value = new Map([[FOLDER, [{ pubkey: ANNA }]]]);
		closeAccessForAll.mockResolvedValue(undefined);
		const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
		vi.stubGlobal("confirm", confirm);
		render(<Host />);
		await click(screen.getByText("open access"));
		await click(screen.getByRole("button", { name: t("files.accessCloseAll") }));
		expect(closeAccessForAll).not.toHaveBeenCalled();
		await click(screen.getByRole("button", { name: t("files.accessCloseAll") }));
		expect(closeAccessForAll).toHaveBeenCalledWith(OWNER, null, null, FOLDER, publish);
		expect(confirm).toHaveBeenCalledTimes(2);
		await waitFor(() => expect(screen.queryByRole("button", { name: t("files.accessCloseAll") })).toBeNull());
	});

	test("лист «Доступ»: «убрать» у Анны — после подтверждения отзывается именно её доступ", async () => {
		shareGrantees.value = new Map([[FOLDER, [{ pubkey: ANNA }, { pubkey: BORIS }]]]);
		revokeAccess.mockResolvedValue(undefined);
		vi.stubGlobal("confirm", vi.fn(() => true));
		render(<Host />);
		await click(screen.getByText("open access"));
		await click(screen.getByRole("button", { name: t("files.accessRevokeAria", { name: "Anna" }) }));
		expect(revokeAccess).toHaveBeenCalledTimes(1);
		const [owner, , , nodeId, pubkey] = revokeAccess.mock.calls[0];
		expect([owner, nodeId, pubkey]).toEqual([OWNER, FOLDER, ANNA]);
	});

	test("«Добавить людей» из листа «Доступ» открывает «Поделиться», где уже имеющие доступ заблокированы", async () => {
		shareGrantees.value = new Map([[FOLDER, [{ pubkey: ANNA }]]]);
		render(<Host />);
		await click(screen.getByText("open access"));
		await click(screen.getByRole("button", { name: t("files.accessAddPeople") }));
		const anna = screen.getByLabelText("Anna");
		expect(anna.checked && anna.disabled).toBe(true);
		expect(screen.getByLabelText("Boris").disabled).toBe(false);
	});
});
