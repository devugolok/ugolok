// Стартовый экран и пришедшая ссылка-приглашение (frontend-guide.md, быстрый выигрыш №3):
// вид главной выводится при отрисовке из счётчика inviteArrivals, без эффекта. Тест проверяет
// глазами человека: ссылка пришла — сразу «Вас позвали», «Не сейчас» — снова главная,
// та же ссылка ещё раз — снова «Вас позвали» (ради этого и счётчик, а не флаг).
import { describe, test, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/preact";
import { act } from "preact/test-utils";
import Unlock from "../../src/ui/screens/unlock/index.jsx";
import { acceptInviteUrl, pendingInvite } from "../../src/ui/signals/rooms.js";
import { buildInviteUrl } from "../../src/domain/rooms/room-invite.js";
import { t } from "../../src/ui/signals/i18n.js";

const inviteUrl = buildInviteUrl("https://ugolok.test/", { name: "Room of mom", password: "", suffix: "a1b2c3" });

async function renderHome() {
	render(<Unlock />);
	await screen.findByText(t("unlock.start.firstTitle"));
}

async function arrive() {
	await act(() => {
		expect(acceptInviteUrl(inviteUrl)).toBe(true);
	});
}

describe("стартовый экран: ссылка-приглашение", () => {
	test("ссылка открывает «Вас позвали» с именем комнаты и забирается из очереди", async () => {
		await renderHome();
		await arrive();
		expect(screen.getByText(t("quick.inviteEntry.title"))).toBeTruthy();
		expect(screen.getByText(/Room of mom/)).toBeTruthy();
		expect(screen.queryByText(t("unlock.start.firstTitle"))).toBeNull();
		expect(pendingInvite.value).toBeNull();
	});

	test("«Не сейчас» — главная; та же ссылка ещё раз — снова «Вас позвали»", async () => {
		await renderHome();
		await arrive();
		await act(() => fireEvent.click(screen.getByRole("button", { name: t("quick.inviteEntry.notNow") })));
		expect(screen.getByText(t("unlock.start.firstTitle"))).toBeTruthy();
		expect(screen.queryByText(t("quick.inviteEntry.title"))).toBeNull();
		await arrive();
		expect(screen.getByText(t("quick.inviteEntry.title"))).toBeTruthy();
	});

	test("ссылка, пришедшая на странице «Справка», тоже открывает приглашение", async () => {
		await renderHome();
		await act(() => fireEvent.click(screen.getByRole("button", { name: t("unlock.main.helpLink") })));
		expect(screen.queryByText(t("unlock.start.firstTitle"))).toBeNull();
		await arrive();
		expect(screen.getByText(t("quick.inviteEntry.title"))).toBeTruthy();
	});
});
