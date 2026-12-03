// Отправка комментария не должна молча терять текст.
//
// Пока комментарий уходит (загрузка вложений, подпись, relay), поле не заблокировано — человек
// может дописать следующий. Раньше после успешной отправки поле очищалось целиком (setText("")),
// и дописанное за это время пропадало без следа. Теперь убирается только отправленная часть.
export function textAfterSend(current, sent) {
	if (current === sent) return "";
	if (sent && current.startsWith(sent)) return current.slice(sent.length).replace(/^\s+/, "");
	return current;
}
