// «Быстрая связь» (screens/quick): экран входа и комната разговора глазами человека.
// Сеть, комната и звук подменены: room-session.js отдаёт поддельную сессию, которой тест
// сам двигает состояния (люди, сообщения, связь с relay, рёбра голоса), room-audio.js —
// управляемый флаг «браузер блокирует звук». Проверяется то, что видно, и что уходит в сессию.
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/preact";
import { act } from "preact/test-utils";

const rooms = vi.hoisted(() => ({ createRoom: null, joinRoom: null, joinRoomByPassword: null }));
const audio = vi.hoisted(() => ({ blocked: false, enableSound: null }));

vi.mock("../../src/domain/rooms/room-session.js", async (importOriginal) => ({
	...(await importOriginal()),
	createRoom: (...a) => rooms.createRoom(...a),
	joinRoom: (...a) => rooms.joinRoom(...a),
	joinRoomByPassword: (...a) => rooms.joinRoomByPassword(...a),
}));
vi.mock("../../src/ui/components/room-audio.js", () => ({
	useRoomAudio: () => ({ audioBlocked: audio.blocked, enableSound: audio.enableSound }),
}));
vi.mock("../../src/domain/settings/bootstrap-endpoints.js", async (importOriginal) => ({
	...(await importOriginal()),
	resolveCallIceServers: vi.fn(async () => ({ iceServers: [], turn: "ok" })),
	getLastTurnStatus: () => null,
}));

import Quick, { activeRoomSummary } from "../../src/ui/screens/quick/index.jsx";
import { pendingInvite } from "../../src/ui/signals/rooms.js";
import { MAX_VOICE_PARTICIPANTS } from "../../src/domain/rooms/room-session.js";
import { buildInviteUrl } from "../../src/domain/rooms/room-invite.js";
import { t, tPlural } from "../../src/ui/signals/i18n.js";

const SELF = "a".repeat(64);
const BOB = "b".repeat(64);
const CAROL = "c".repeat(64);

// Поддельная сессия комнаты: тот же набор методов, что читает экран. emit() — как onChange сессии.
function fakeSession(opts, init = {}) {
	const state = {
		present: [{ pubkey: SELF, nick: opts.nick, inVoice: false }],
		messages: [],
		race: null,
		connection: "connected",
		voice: false,
		edges: [],
		suffix: "s1",
		...init,
	};
	const s = {
		opts,
		state,
		// Как у настоящей сессии: каждый снимок — новый массив (экран перерисовывается на каждый onChange).
		getPresent: () => state.present.slice(),
		getMessages: () => state.messages.slice(),
		getRaceOutcome: () => state.race,
		getConnectionState: () => state.connection,
		isVoiceActive: () => state.voice,
		getEdgeStates: () => state.edges,
		getPubkeyHex: () => SELF,
		getSuffix: () => state.suffix,
		getPrivKey: () => new Uint8Array(32),
		joinVoice: vi.fn(async () => {
			state.voice = true;
		}),
		leaveVoice: vi.fn(() => {
			state.voice = false;
		}),
		setMicEnabled: vi.fn(),
		sendChat: vi.fn(async () => {}),
		retryVoiceEdge: vi.fn(),
		close: vi.fn(),
		emit(patch) {
			Object.assign(state, patch);
			opts.onChange();
		},
	};
	return s;
}

let sessions;
beforeEach(() => {
	sessions = [];
	const make = (init) => async (opts) => {
		const s = fakeSession(opts, init);
		sessions.push(s);
		return s;
	};
	rooms.createRoom = vi.fn(make());
	rooms.joinRoom = vi.fn(make());
	rooms.joinRoomByPassword = vi.fn(make());
	audio.blocked = false;
	audio.enableSound = vi.fn();
	pendingInvite.value = null;
	// happy-dom: у <audio> нет воспроизведения, у <dialog> — модального показа.
	vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
	if (!HTMLDialogElement.prototype.showModal) HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
	if (!HTMLDialogElement.prototype.close) HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
});
afterEach(() => {
	vi.restoreAllMocks();
	for (const el of document.querySelectorAll("audio")) el.remove();
});

const click = (el) => act(async () => fireEvent.click(el));
const type = (el, value) => act(() => fireEvent.input(el, { target: { value } }));
const button = (name) => screen.getByRole("button", { name });
const notice = () => document.querySelector(".quick-room__notice")?.textContent ?? null;
const last = () => sessions[sessions.length - 1];
const emit = (patch) => act(() => last().emit(patch));

async function startRoom(props = {}, nick = "") {
	const utils = render(<Quick onExit={props.onExit ?? vi.fn()} onMinimize={props.onMinimize} />);
	if (nick) await type(screen.getByLabelText(t("quick.entry.nickLabel")), nick);
	await click(button(t("quick.entry.startButton")));
	await screen.findByText(t("quick.room.aloneTitle"));
	return utils;
}

async function withBob(extra = {}) {
	await emit({ present: [{ pubkey: SELF, nick: "Me", inVoice: false }, { pubkey: BOB, nick: "Bob", inVoice: false }], ...extra });
}

describe("«Быстрая связь»: вход", () => {
	test("«Начать разговор»: имя по умолчанию «Разговор», случайный пароль, ник «Гость»; в комнате — «пока только вы» и ссылка", async () => {
		await startRoom();
		const opts = rooms.createRoom.mock.calls[0][0];
		expect(opts.name).toBe(t("quick.entry.defaultRoomName"));
		expect(opts.password).toMatch(/^[0-9a-f]{32}$/);
		expect(opts.nick).toBe(t("quick.anonymousNick"));
		expect(opts.openMode).toBe(false);
		expect(screen.getByRole("heading", { level: 2, name: t("quick.entry.defaultRoomName") })).toBeTruthy();
		expect(screen.getByText(t("quick.room.subtitleAlone"))).toBeTruthy();
		expect(button(t("quick.room.copyInviteButton"))).toBeTruthy();
		expect(activeRoomSummary.value).toEqual({ name: t("quick.entry.defaultRoomName"), count: 1 });
	});

	test("«пускать по названию и паролю» без обоих полей — ошибка, комната не создаётся", async () => {
		render(<Quick onExit={vi.fn()} />);
		await click(screen.getByRole("checkbox"));
		await click(button(t("quick.entry.startButton")));
		expect(screen.getByRole("alert").textContent).toBe(t("quick.entry.openModeNeedsBoth"));
		expect(rooms.createRoom).not.toHaveBeenCalled();
	});

	test("создать не вышло — сообщение, остаёмся на входе", async () => {
		rooms.createRoom = vi.fn(async () => {
			throw new Error("relay down");
		});
		render(<Quick onExit={vi.fn()} />);
		await click(button(t("quick.entry.startButton")));
		await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(t("quick.errors.createFailed")));
		expect(button(t("quick.entry.startButton")).disabled).toBe(false);
	});

	test("по ссылке: мусор — «неверная ссылка»; настоящая — вход с её названием, паролем и суффиксом", async () => {
		render(<Quick onExit={vi.fn()} />);
		await click(button(t("quick.entry.pasteLinkAction")));
		const field = screen.getByLabelText(t("quick.entry.linkLabel"));
		await type(field, "hello");
		await click(button(t("quick.entry.joinButton")));
		expect(screen.getByRole("alert").textContent).toBe(t("quick.errors.invalidLink"));
		await type(field, buildInviteUrl("https://ugolok.test/", { name: "Family", password: "pw1", suffix: "x9" }));
		await click(button(t("quick.entry.joinButton")));
		await screen.findByRole("heading", { level: 2, name: "Family" });
		const opts = rooms.joinRoom.mock.calls[0][0];
		expect([opts.name, opts.password, opts.suffix]).toEqual(["Family", "pw1", "x9"]);
	});

	test("по названию и паролю: не нашлась — «комната не найдена»; «← Назад» — снова «Начать разговор»", async () => {
		rooms.joinRoomByPassword = vi.fn(async () => {
			throw new Error("nope");
		});
		render(<Quick onExit={vi.fn()} />);
		await click(button(t("quick.entry.havePasswordAction")));
		await type(screen.getByLabelText(t("quick.entry.nameLabel")), "Family");
		await type(screen.getByLabelText(t("quick.entry.passwordLabel")), "pw1");
		await click(button(t("quick.entry.joinButton")));
		await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(t("quick.errors.notFound")));
		expect(rooms.joinRoomByPassword.mock.calls[0][0]).toMatchObject({ name: "Family", password: "pw1" });
		await click(button(t("quick.entry.backToStart")));
		expect(button(t("quick.entry.startButton"))).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	test("пришёл по приглашению: «Вас позвали» с именем, вход с моим ником; ошибка входа видна", async () => {
		pendingInvite.value = { name: "Family", password: "pw1", suffix: "x9" };
		rooms.joinRoom = vi.fn(async () => {
			throw new Error("offline");
		});
		render(<Quick onExit={vi.fn()} />);
		expect(screen.getByText(t("quick.inviteEntry.leadNamed", { name: "Family" }))).toBeTruthy();
		await type(screen.getByLabelText(t("quick.entry.nickLabel")), "Ann");
		await click(button(t("quick.inviteEntry.joinButton")));
		await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(t("quick.errors.joinFailed")));
		expect(rooms.joinRoom.mock.calls[0][0]).toMatchObject({ name: "Family", password: "pw1", suffix: "x9", nick: "Ann" });
	});

	test("приглашение: «Не сейчас» — выход наружу", async () => {
		pendingInvite.value = { name: "Family", password: "pw1", suffix: "x9" };
		const onExit = vi.fn();
		render(<Quick onExit={onExit} />);
		await click(button(t("quick.inviteEntry.notNow")));
		expect(onExit).toHaveBeenCalledTimes(1);
	});
});

describe("«Быстрая связь»: комната", () => {
	test("пришёл собеседник: список людей («Вы» первым), подзаголовок с числом людей", async () => {
		await startRoom();
		await withBob();
		const names = [...document.querySelectorAll(".quick-person__name")].map((n) => n.textContent);
		expect(names).toEqual([t("quick.room.selfName"), "Bob"]);
		expect(screen.getByText(tPlural("quick.room.peopleCount", 2))).toBeTruthy();
		expect(screen.getByText(t("quick.room.emptyChat"))).toBeTruthy();
		expect(activeRoomSummary.value.count).toBe(2);
	});

	test("чат: Enter отправляет, пустое не отправляется, сообщения видны", async () => {
		await startRoom();
		const box = screen.getByLabelText(t("quick.room.chatPlaceholder"));
		expect(button(t("quick.room.sendButton")).disabled).toBe(true);
		await type(box, "  hi there  ");
		await act(() => fireEvent.keyDown(box, { key: "Enter" }));
		expect(last().sendChat).toHaveBeenCalledWith("hi there");
		expect(box.value).toBe("");
		await withBob({ messages: [{ id: "m1", pubkey: BOB, nick: "Bob", text: "hello from bob", createdAt: Date.now() }] });
		expect(screen.getByText("hello from bob")).toBeTruthy();
	});

	test("связь с relay: пропала — «соединение потеряно», переподключается — «подключаемся», вернулась — плашки нет", async () => {
		await startRoom();
		expect(notice()).toBeNull();
		await emit({ connection: "disconnected" });
		expect(notice()).toContain(t("quick.room.noticeOffline"));
		await emit({ connection: "connecting" });
		expect(notice()).toContain(t("quick.room.noticeConnecting"));
		await emit({ connection: "subscribed" });
		expect(notice()).toBeNull();
	});

	test("гонка одинаковых комнат: плашка «перейти» → закрыть эту и войти в комнату-победителя", async () => {
		await startRoom();
		const first = last();
		await emit({ race: { winningSuffix: "win7" } });
		expect(notice()).toContain(t("quick.room.noticeRace"));
		await click(button(t("quick.room.noticeRaceAction")));
		expect(first.close).toHaveBeenCalled();
		expect(rooms.joinRoom.mock.calls[0][0]).toMatchObject({ name: t("quick.entry.defaultRoomName"), password: first.opts.password, suffix: "win7" });
		await waitFor(() => expect(notice()).toBeNull());
	});
});

describe("«Быстрая связь»: голос", () => {
	test("включить голос → микрофон и «выйти из голоса»; микрофон выкл/вкл уходит в сессию; выход из голоса", async () => {
		await startRoom();
		await click(button(t("quick.room.joinVoiceButton")));
		await waitFor(() => expect(last().joinVoice).toHaveBeenCalled());
		const mic = await screen.findByRole("button", { name: t("quick.room.micButton") });
		expect(mic.getAttribute("aria-pressed")).toBe("true");
		await click(mic);
		expect(last().setMicEnabled).toHaveBeenLastCalledWith(false);
		const micOff = button(t("quick.room.micOffButton"));
		expect(micOff.getAttribute("aria-pressed")).toBe("false");
		await click(micOff);
		expect(last().setMicEnabled).toHaveBeenLastCalledWith(true);
		await click(button(t("quick.room.leaveVoiceButton")));
		expect(last().leaveVoice).toHaveBeenCalled();
		expect(button(t("quick.room.joinVoiceButton"))).toBeTruthy();
	});

	test("микрофон не разрешён — понятное сообщение, комната и чат остаются", async () => {
		await startRoom();
		last().joinVoice.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
		await click(button(t("quick.room.joinVoiceButton")));
		await waitFor(() => expect(notice()).toContain(t("quick.room.voiceMicDeniedError")));
		expect(button(t("quick.room.joinVoiceButton"))).toBeTruthy();
		expect(screen.getByLabelText(t("quick.room.chatPlaceholder"))).toBeTruthy();
	});

	test("голос заполнен / иная ошибка — свои сообщения; все места заняты — кнопка недоступна", async () => {
		await startRoom();
		last().joinVoice.mockRejectedValueOnce(new Error("Голосовая часть заполнена"));
		await click(button(t("quick.room.joinVoiceButton")));
		await waitFor(() => expect(notice()).toContain(t("quick.room.voiceFullError")));
		last().joinVoice.mockRejectedValueOnce(new Error("ice failed"));
		await click(button(t("quick.room.joinVoiceButton")));
		await waitFor(() => expect(notice()).toContain(t("quick.room.voiceJoinError")));
		const full = Array.from({ length: MAX_VOICE_PARTICIPANTS }, (_, i) => ({ pubkey: String(i).repeat(64).slice(0, 64), nick: `P${i}`, inVoice: true }));
		await emit({ present: [{ pubkey: SELF, nick: "Me", inVoice: false }, ...full] });
		const noSlots = button(t("quick.room.voiceNoSlots"));
		expect(noSlots.disabled).toBe(true);
	});

	test("рёбра голоса: устанавливается — «подключаемся…»; не восстановилось за 4 попытки — «вас не слышно» и «повторить»", async () => {
		await startRoom();
		await withBob();
		await click(button(t("quick.room.joinVoiceButton")));
		await screen.findByRole("button", { name: t("quick.room.micButton") });
		const people = (inVoice) => [{ pubkey: SELF, nick: "Me", inVoice: true }, { pubkey: BOB, nick: "Bob", inVoice }, { pubkey: CAROL, nick: "Carol", inVoice: true }];
		await emit({ voice: true, present: people(true), edges: [{ peer: BOB, phase: "opening" }, { peer: CAROL, phase: "connected" }] });
		expect(screen.getAllByText(t("quick.room.edgeOpeningHint"))).toHaveLength(1);
		await emit({ edges: [{ peer: BOB, phase: "recovering", attempts: 2 }] });
		expect(screen.getAllByText(t("quick.room.edgeOpeningHint"))).toHaveLength(1);
		await emit({ edges: [{ peer: BOB, phase: "broken", attempts: 4 }] });
		expect(screen.getByRole("alert").textContent).toBe(t("quick.room.edgeBrokenHint"));
		await click(button(t("quick.room.edgeRetryButton")));
		expect(last().retryVoiceEdge).toHaveBeenCalledWith(BOB);
	});

	test("браузер блокирует звук — плашка «включить звук» вызывает разблокировку", async () => {
		await startRoom();
		audio.blocked = true;
		await click(button(t("quick.room.joinVoiceButton")));
		await screen.findByRole("button", { name: t("quick.room.micButton") });
		expect(notice()).toContain(t("quick.room.noticeAudioBlocked"));
		await click(button(t("quick.room.enableSoundButton")));
		expect(audio.enableSound).toHaveBeenCalled();
	});
});

describe("«Быстрая связь»: конец разговора", () => {
	test("одна в пустой комнате — «Завершить» выходит сразу, без вопроса", async () => {
		const onExit = vi.fn();
		await startRoom({ onExit });
		await click(button(t("quick.room.endButton")));
		expect(onExit).toHaveBeenCalledTimes(1);
	});

	test("с собеседником — спрашивает: «Остаться» ничего не делает, «Завершить» — выход", async () => {
		const onExit = vi.fn();
		await startRoom({ onExit });
		await withBob();
		await click(button(t("quick.room.endButton")));
		const dialog = document.querySelector("dialog.quick-end-dialog");
		expect(dialog.hasAttribute("open")).toBe(true);
		await click(screen.getByRole("button", { name: t("quick.room.endConfirmStay"), hidden: true }));
		expect(dialog.hasAttribute("open")).toBe(false);
		expect(onExit).not.toHaveBeenCalled();
		await click(button(t("quick.room.endButton")));
		const yes = [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === t("quick.room.endConfirmYes"));
		await click(yes);
		expect(onExit).toHaveBeenCalledTimes(1);
	});

	test("уход с экрана закрывает сессию и гасит сводку в боковой панели", async () => {
		const { unmount } = await startRoom();
		const s = last();
		expect(activeRoomSummary.value).not.toBeNull();
		await act(() => unmount());
		expect(s.close).toHaveBeenCalled();
		expect(activeRoomSummary.value).toBeNull();
	});

	test("«Свернуть» есть, только если её передали, и зовёт её", async () => {
		const onMinimize = vi.fn();
		await startRoom({ onMinimize });
		await click(button(t("quick.room.minimizeAria")));
		expect(onMinimize).toHaveBeenCalled();
	});
});
