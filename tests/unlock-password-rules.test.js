// Проверка логина и пароля нового аккаунта — общая для регистрации на главной и «Для опытных».
import { test } from "node:test";
import assert from "node:assert/strict";
import { newAccountError, MIN_PASSWORD_LENGTH } from "../src/ui/screens/unlock/password-rules.js";

const ok = "x".repeat(MIN_PASSWORD_LENGTH);

test("пустой или из пробелов логин — первая ошибка, даже при плохом пароле", () => {
	assert.deepEqual(newAccountError({ login: "   ", password: "1", confirm: "2" }), { key: "unlock.main.registerBox.loginRequiredError" });
});

test("пароль короче минимума — ошибка с числом min; ровно минимум — проходит", () => {
	assert.deepEqual(newAccountError({ login: "anna", password: ok.slice(1), confirm: ok.slice(1) }), {
		key: "unlock.main.registerBox.passwordTooShortError",
		params: { min: MIN_PASSWORD_LENGTH },
	});
	assert.equal(newAccountError({ login: "anna", password: ok, confirm: ok }), null);
});

test("повтор пароля не совпал — ошибка несовпадения", () => {
	assert.deepEqual(newAccountError({ login: "anna", password: ok, confirm: ok + "!" }), { key: "unlock.main.registerBox.passwordMismatchError" });
});
