// Идёт ли сейчас обмен с Blossom (заливка или чтение). Индикатор статуса сервисов
// не делает пробу поверх живой передачи: на узком канале (телефон через VPN) проба
// ждёт в очереди за мегабайтами и ложно краснеет («сервис недоступен» сразу после
// пришедшего видео, 2026-10-20). Передача сама по себе — доказательство, что сервис жив.
import { blossomQueue } from "./blossom-queue.js";

let activeUploads = 0;

export function beginBlossomUpload() {
	activeUploads++;
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		activeUploads = Math.max(0, activeUploads - 1);
	};
}

export function isBlossomBusy() {
	if (activeUploads > 0) return true;
	try {
		const stats = blossomQueue.stats;
		return (stats?.running ?? 0) > 0;
	} catch {
		return false;
	}
}

export function _resetBlossomActivityForTests() {
	activeUploads = 0;
}
