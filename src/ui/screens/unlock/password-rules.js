// Минимальная длина пароля аккаунта: проверка при регистрации и подпись поля «Пароль».
export const MIN_PASSWORD_LENGTH = 8;

// Проверка логина и пароля нового аккаунта (регистрация на главной и «Для опытных»).
// Возвращает { key, params } первой ошибки для t() или null, если всё в порядке.
export function newAccountError({ login, password, confirm }) {
	if (!login.trim()) return { key: "unlock.main.registerBox.loginRequiredError" };
	if (password.length < MIN_PASSWORD_LENGTH) return { key: "unlock.main.registerBox.passwordTooShortError", params: { min: MIN_PASSWORD_LENGTH } };
	if (password !== confirm) return { key: "unlock.main.registerBox.passwordMismatchError" };
	return null;
}
