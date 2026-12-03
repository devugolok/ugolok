import { test } from "node:test";
import assert from "node:assert/strict";
import { buildInviteUrl, parseInviteHash, parseInviteLocation, parseInviteText, encodeInvitePayload } from "../src/domain/rooms/room-invite.js";

const invite = { name: "Комната мамы", password: "", suffix: "a1b2c3" };

test("ссылка — путь /r (для Android App Links), данные во фрагменте", () => {
	const url = buildInviteUrl("https://ugolok.tech/", invite);
	assert.match(url, /^https:\/\/ugolok\.tech\/r#[A-Za-z0-9_-]+$/);
});

test("базовый адрес с чужим фрагментом или уже /r — ссылка всё равно /r", () => {
	assert.ok(buildInviteUrl("https://ugolok.tech/#/main", invite).startsWith("https://ugolok.tech/r#"));
	assert.ok(buildInviteUrl("https://ugolok.tech/r", invite).startsWith("https://ugolok.tech/r#"));
});

test("свой сервер в подкаталоге — /app/r", () => {
	assert.ok(buildInviteUrl("https://x.test/app/", invite).startsWith("https://x.test/app/r#"));
});

test("туда и обратно через адрес: кириллица, пароль, спецсимволы", () => {
	const full = { name: "Дача / 🏡", password: "п@р+оль=", suffix: "zz9" };
	const url = new URL(buildInviteUrl("https://x.test/app/", full));
	assert.deepEqual(parseInviteLocation({ pathname: url.pathname, hash: url.hash }), full);
});

test("старый вид #/r/<данные> на главной по-прежнему открывается", () => {
	const old = "#/r/" + encodeInvitePayload(invite);
	assert.deepEqual(parseInviteLocation({ pathname: "/", hash: old }), invite);
	assert.deepEqual(parseInviteHash(old), invite);
	assert.deepEqual(parseInviteText("https://ugolok.tech/" + old), invite);
});

test("главная с обычным фрагментом — не приглашение", () => {
	assert.equal(parseInviteLocation({ pathname: "/", hash: "#/download" }), null);
	assert.equal(parseInviteLocation({ pathname: "/r", hash: "" }), null);
});

test("parseInviteText понимает полную ссылку с мусором вокруг", () => {
	const url = buildInviteUrl("https://ugolok.tech/", invite);
	assert.deepEqual(parseInviteText(`  Заходи: ${url}\n`), invite);
});

test("parseInviteText понимает старый формат roomlink:v1:", () => {
	const legacy = "roomlink:v1:" + btoa(unescape(encodeURIComponent(JSON.stringify(invite))));
	assert.deepEqual(parseInviteText(legacy), invite);
});

test("мусор и неполные данные — null", () => {
	assert.equal(parseInviteHash("#/main"), null);
	assert.equal(parseInviteHash("#/r/"), null);
	assert.equal(parseInviteHash("#/r/!!!"), null);
	assert.equal(parseInviteHash("#/r/" + encodeInvitePayload({ name: "a", password: "b", suffix: "" })), null);
	assert.equal(parseInviteText("просто текст"), null);
	assert.equal(parseInviteText(null), null);
});
