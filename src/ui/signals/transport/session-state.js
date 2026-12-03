// Общее состояние сеанса транспорта (transport-decomposition.md, шаг 13): сигналы для экранов,
// поколение сеанса, реестр подписок и живые объекты текущего сеанса (пул, воркер, проверка
// подписей). Нижний слой: его читают и session.js, и login-sequence.js, не импортируя друг друга.
// Пишут live только session.js (сброс в teardown) и login-sequence.js (создание при входе);
// остальные читают в момент обращения (ctx, queries): пул пересоздаётся при входе и смене relay.
import { signal } from "@preact/signals";
import { createConnectSession } from "../connect-session.js";
import { createSubscriptionRegistry } from "./registry.js";

export const connState = signal("disconnected");
export const synced = signal(false);
export const connectSession = createConnectSession();
// Постоянные подписчики сеанса — только в слотах реестра (teardown → stopAll).
export const subscriptions = createSubscriptionRegistry();
export const live = { connection: null, cryptoWorker: null, verifyBatch: null };

export function waitForConnState(conn, predicate, timeoutMs) {
	return new Promise((resolve, reject) => {
		if (predicate(conn.getState())) return resolve();
		const t0 = Date.now();
		const iv = setInterval(() => {
			if (predicate(conn.getState())) {
				clearInterval(iv);
				resolve();
			} else if (Date.now() - t0 > timeoutMs) {
				clearInterval(iv);
				reject(new Error(`таймаут ожидания состояния соединения (сейчас: "${conn.getState()}")`));
			}
		}, 50);
	});
}
