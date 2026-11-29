// «Паспорт сеанса» для отделов транспорта (transport-decomposition.md, вариант A): отделы
// routes/* не импортируют transport.js и друг друга — соединение, проверку подписей, слоты
// подписчиков и отправку они получают отсюда. Геттеры читают ТЕКУЩЕЕ значение сеанса в момент
// обращения (как раньше переменные модуля transport.js): пул пересоздаётся при входе и смене relay.
let bound = null;

export function bindTransportContext(next) {
	bound = next;
}

function need() {
	if (!bound) throw new Error("transport ctx: сеанс не привязан (bindTransportContext)");
	return bound;
}

export const ctx = {
	get connection() {
		return need().connection();
	},
	get verifyBatch() {
		return need().verifyBatch();
	},
	get subs() {
		return need().subs;
	},
	get session() {
		return need().session;
	},
	publish(event) {
		return need().publish(event);
	},
};
