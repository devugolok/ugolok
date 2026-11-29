// Реестр постоянных подписчиков сеанса (transport-decomposition.md, шаг 3; правило «список детей»
// из надзирателей OTP). Каждый постоянный подписчик живёт в слоте реестра, а не в отдельной
// переменной модуля: teardown() очищает ВСЕ слоты одним stopAll(), и новый подписчик не может
// «забыться» при сбросе (такая ошибка уже была: пять подписчиков держали закрытый пул).
// Подписчик не закрывается здесь: его REQ умирают вместе с соединением, которое закрывает teardown.
export function createSubscriptionRegistry() {
	const slots = Object.create(null);
	return {
		// Слоты по имени: subs.groupMessage = createSubscriber(...), if (!subs.groupMessage) ...
		slots,
		names() {
			return Object.keys(slots).filter((name) => slots[name] != null);
		},
		stopAll() {
			for (const name of Object.keys(slots)) delete slots[name];
		},
	};
}
