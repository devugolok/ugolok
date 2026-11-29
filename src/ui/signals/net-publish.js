// Точка публикации для экранов, которым нельзя импортировать transport.js:
// фасад тянет сценарий входа и воркер Vite, а прямой импорт отдела транспорта
// запрещён. Сам транспорт подставляет функцию при загрузке.
import { DomainError } from "../../domain/errors.js";

export function noConnectionError() {
	return new DomainError("нет активного соединения — вызовите ensureConnected() перед publish()", "errors.noConnection");
}

let publishImpl = async () => {
	throw noConnectionError();
};

export function setNetPublish(fn) {
	publishImpl = fn;
}

export function netPublish(event) {
	return publishImpl(event);
}
