// Единственный статический импорт "?worker&inline" в domain-слое — ТОЛЬКО
// здесь, и этот файл сам грузится ЛЕНИВО (динамическим import()) из
// stream-upload.js, никогда статически (CONTRACTS.md, "Этап C" —
// ?worker&inline не резолвится под node --test).
import * as Comlink from "comlink";
import CryptoWorker from "../../workers/crypto.worker.js?worker&inline";

// Ленивый собственный синглтон — НЕ переиспользует worker transport.js
// (тот приватный, привязан к жизненному циклу подключения; домен не
// полагается на UI-состояние). Создаётся при первом реальном вызове,
// живёт до конца вкладки (дёшев, используется редко — не завершается явно).
let workerApi = null;
function getWorkerApi() {
	if (!workerApi) workerApi = Comlink.wrap(new CryptoWorker());
	return workerApi;
}

export async function encryptChunkRemote(chunkBytes, fileKey, chunkIndex) {
	return getWorkerApi().encryptChunk(chunkBytes, fileKey, chunkIndex);
}

// Сеанс заливки целиком в воркере: срез файла -> шифрование -> оба SHA-256
// (chunk-sealer.js). Интерфейс тот же, что у createChunkSealer: seal()/finish(),
// плюс drop() на отмене, чтобы воркер не держал состояние брошенной заливки.
export async function openWorkerSealer() {
	const api = getWorkerApi();
	const id = await api.openSealer();
	return {
		seal: (slice, fileKey, index) => api.sealChunk(id, slice, fileKey, index),
		finish: () => api.finishSealer(id),
		drop: () => api.dropSealer(id),
	};
}
