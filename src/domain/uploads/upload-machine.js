// Автомат загрузки ОДНОГО файла (2026-10-22, обрывы связи на телефоне): таблица для движка
// core/fsm (docs/fsm.md) — без XState. Драйвер — resilient-upload.js.
//
//   queued ─START→ sealing ─SEALED→ uploading ─UPLOADED→ done
//                     │                 │  ↑
//                   FATAL           TRANSIENT RETRY (по таймеру, когда есть сеть)
//                     ↓                 ↓  │
//                  failed ←(попытки кончились)─ waiting
//   CANCEL из любого незавершённого → cancelled
//
// sealing — только локальная работа (шифрование): его ошибка всегда окончательная.
// uploading — сеть: временный отказ (обрыв, таймаут, 0/502/503/504) ведёт в waiting, если
// попытки не кончились; осмысленный отказ сервера (квота, 4xx) — сразу failed.
// OFFLINE/ONLINE только отмечают, есть ли сеть; в waiting RETRY без сети не срабатывает.

export const UPLOAD_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 30_000];
export const UPLOAD_MAX_RETRIES = UPLOAD_RETRY_DELAYS_MS.length;

export function retryDelayMs(retry, delays = UPLOAD_RETRY_DELAYS_MS) {
	return delays[Math.min(Math.max(retry, 1), delays.length) - 1];
}

const scheduleRetry = (ctx, p) => {
	ctx.retries += 1;
	ctx.delayMs = retryDelayMs(ctx.retries, ctx.delays);
	ctx.error = p?.error ?? null;
};
const giveUp = (ctx, p) => {
	ctx.error = p?.error ?? null;
	ctx.delayMs = null;
};

export const UPLOAD_MACHINE = {
	id: "upload",
	initial: "queued",
	final: ["done", "failed", "cancelled"],
	// Сеть пропала/появилась — отмечаем в любом незавершённом состоянии (обрыв часто приходит
	// посреди заливки, а решать «ждать сеть» нужно уже в waiting).
	on: { CANCEL: "cancelled", OFFLINE: { action: (ctx) => (ctx.offline = true) }, ONLINE: { action: (ctx) => (ctx.offline = false) } },
	states: {
		queued: { on: { START: "sealing" }, ignore: ["PROGRESS"], forbid: ["SEALED", "UPLOADED", "TRANSIENT", "FATAL", "RETRY"] },
		sealing: { on: { SEALED: "uploading", FATAL: { target: "failed", action: giveUp } }, ignore: ["PROGRESS"], forbid: ["START", "UPLOADED", "TRANSIENT", "RETRY"] },
		uploading: {
			on: {
				UPLOADED: "done",
				FATAL: { target: "failed", action: giveUp },
				TRANSIENT: [
					{ target: "waiting", guard: (ctx) => ctx.retries < ctx.maxRetries, action: scheduleRetry },
					{ target: "failed", action: giveUp },
				],
			},
			ignore: ["PROGRESS"],
			forbid: ["START", "SEALED", "RETRY"],
		},
		waiting: {
			on: {
				RETRY: { target: "uploading", guard: (ctx) => !ctx.offline },
			},
			ignore: ["PROGRESS"],
			forbid: ["START", "SEALED", "UPLOADED", "TRANSIENT", "FATAL"],
		},
		done: { ignore: ["START", "SEALED", "UPLOADED", "TRANSIENT", "FATAL", "RETRY", "PROGRESS", "OFFLINE", "ONLINE", "CANCEL"] },
		failed: { ignore: ["START", "SEALED", "UPLOADED", "TRANSIENT", "FATAL", "RETRY", "PROGRESS", "OFFLINE", "ONLINE", "CANCEL"] },
		cancelled: { ignore: ["START", "SEALED", "UPLOADED", "TRANSIENT", "FATAL", "RETRY", "PROGRESS", "OFFLINE", "ONLINE", "CANCEL"] },
	},
};

export function initialUploadContext({ maxRetries = UPLOAD_MAX_RETRIES, delays = UPLOAD_RETRY_DELAYS_MS, offline = false } = {}) {
	return { retries: 0, maxRetries, delays, delayMs: null, offline, error: null };
}

// Как понимать ошибку сети при заливке. userAborted — человек нажал «Отменить».
// "cancel" — отмена; "transient" — обрыв/таймаут/сервер временно не ответил: повторить;
// "fatal" — осмысленный отказ (квота, размер, 4xx, 500) или непонятная ошибка: не повторять.
const TRANSIENT_STATUSES = new Set([0, 408, 429, 502, 503, 504]);
export function classifyUploadError(err, { userAborted = false } = {}) {
	if (userAborted) return "cancel";
	if (!err) return "fatal";
	// Понятный отказ (квота, размер, только чтение, «сервер отклонил») — DomainError / BlossomRefusal.
	if (err.name === "DomainError" || err.name === "BlossomRefusal") return "fatal";
	// AbortError без отмены человеком — собственный таймаут запроса (combineSignals): связь подвисла.
	if (err.name === "AbortError" || err.name === "TimeoutError") return "transient";
	if (err instanceof TypeError) return "transient"; // fetch: обрыв, DNS, нет сети
	if (err.code === "network-failed") return "transient";
	if (typeof err.status === "number" && TRANSIENT_STATUSES.has(err.status)) return "transient";
	return "fatal";
}
