// Загрузка одного файла с автоповтором при обрывах связи (2026-10-22): драйвер автомата
// upload-machine.js. sealFileForUpload только планирует куски. uploadSealedFile шлёт
// каждый кусок своим PUT и помнит принятые: после обрыва повтор не начинает файл
// с нуля. Когда попытки кончились или загрузку отменили — залитые куски без манифеста
// стираются (иначе они сироты в реестре). Пауза между попытками растёт
// (UPLOAD_RETRY_DELAYS_MS); нет сети (offline) — ждём её появления, попытки при этом
// не тратятся. «Отменить» прерывает и ожидание.
import { createMachine } from "../../core/fsm/fsm.js";
import { UPLOAD_MACHINE, initialUploadContext, classifyUploadError } from "./upload-machine.js";
import { discardPendingChunks, sealFileForUpload, uploadSealedFile } from "../files/stream-upload.js";

function abortError() {
	return new DOMException("Загрузка отменена", "AbortError");
}

function browserNetwork() {
	const hasWindow = typeof window !== "undefined" && typeof window.addEventListener === "function";
	return {
		isOnline: () => (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean" ? navigator.onLine : true),
		subscribe: (onOnline, onOffline) => {
			if (!hasWindow) return () => {};
			window.addEventListener("online", onOnline);
			window.addEventListener("offline", onOffline);
			return () => {
				window.removeEventListener("online", onOnline);
				window.removeEventListener("offline", onOffline);
			};
		},
	};
}

// onState({ state, retries, maxRetries, delayMs, offline, error }) — каждое изменение автомата
// (экран показывает «нет связи — повтор через N с» / «жду сеть»).
// deps: { network: { isOnline(), subscribe(onOnline, onOffline) → unsubscribe }, seal, upload, policy }
export async function uploadFileResilient(file, options = {}, { onState, network = browserNetwork(), seal = sealFileForUpload, upload = uploadSealedFile, policy = {} } = {}) {
	const { signal } = options;
	const machine = createMachine(UPLOAD_MACHINE, {
		context: initialUploadContext({ ...policy, offline: !network.isOnline() }),
		onTransition: () => emit(),
		onForbidden: (msg) => console.warn(msg),
	});
	function emit() {
		const c = machine.context;
		onState?.({ state: machine.current, retries: c.retries, maxRetries: c.maxRetries, delayMs: c.delayMs, offline: c.offline, error: c.error });
	}

	let wake = null; // разбудить ожидание: сеть появилась / отмена
	const unsubscribe = network.subscribe(
		() => {
			machine.send("ONLINE");
			wake?.();
		},
		() => machine.send("OFFLINE"),
	);
	const onAbort = () => {
		machine.send("CANCEL");
		wake?.();
	};
	signal?.addEventListener?.("abort", onAbort, { once: true });

	// Пауза перед повтором: delayMs, а без сети — до её появления (и ещё не меньше секунды).
	function waitForRetry() {
		return new Promise((resolve) => {
			let timer = null;
			const done = () => {
				clearTimeout(timer);
				wake = null;
				resolve();
			};
			const arm = (ms) => {
				clearTimeout(timer);
				timer = setTimeout(() => {
					if (machine.context.offline && !signal?.aborted) return; // ждём ONLINE
					done();
				}, ms);
			};
			wake = () => {
				if (signal?.aborted) return done();
				if (!machine.context.offline) arm(Math.min(machine.context.delayMs ?? 0, 1_000));
			};
			arm(machine.context.delayMs ?? 0);
		});
	}

	try {
		if (signal?.aborted) {
			machine.send("CANCEL");
			throw abortError();
		}
		machine.send("START");
		let sealed;
		try {
			sealed = await seal(file, options);
		} catch (err) {
			if (signal?.aborted || err?.name === "AbortError") {
				machine.send("CANCEL");
				throw signal?.aborted ? abortError() : err;
			}
			machine.send("FATAL", { error: err });
			throw err;
		}
		machine.send("SEALED");
		for (;;) {
			try {
				const result = await upload(sealed, options);
				machine.send("UPLOADED");
				return result;
			} catch (err) {
				const kind = classifyUploadError(err, { userAborted: Boolean(signal?.aborted) });
				if (kind === "cancel") {
					machine.send("CANCEL");
					await discardPendingChunks(sealed, options);
					throw abortError();
				}
				machine.send(kind === "transient" ? "TRANSIENT" : "FATAL", { error: err });
				if (machine.is("failed")) {
					await discardPendingChunks(sealed, options);
					throw err;
				}
				// RETRY без сети не срабатывает (сеть пропала в последний момент) — ждём дальше.
				while (machine.is("waiting")) {
					await waitForRetry();
					if (signal?.aborted || machine.is("cancelled")) {
						machine.send("CANCEL");
						await discardPendingChunks(sealed, options);
						throw abortError();
					}
					machine.send("RETRY");
				}
			}
		}
	} finally {
		unsubscribe();
		signal?.removeEventListener?.("abort", onAbort);
	}
}
