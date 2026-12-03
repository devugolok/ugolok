// Честная полоса отправки вложений. Было: шифрование — фиксированные 0–40%,
// отправка — 40–95%. Замер 2026-10-21 (Android, видео 11,5 МБ): подготовка шла
// ~15 с, сеть — 3,4 с, полоса ползла до 40% и потом «вдруг» долетала до конца.
// Теперь:
//   - фаза подписывается словами: «Подготовка…» (чтение+шифрование+хеш) или
//     «Отправка X / Y МБ» (реальные байты XHR upload);
//   - вес фаз — по ОЖИДАЕМОМУ ВРЕМЕНИ: размер / скорость фазы. Скорость — замер
//     текущей заливки, пока его нет — запомненный с прошлых отправок, пока нет и
//     его — осторожное значение по умолчанию;
//   - доля только растёт (пересчёт весов не откатывает полосу назад) и до
//     конца последнего файла не доходит до 1.
export const DEFAULT_PREP_BYTES_PER_SEC = 3 * 1024 * 1024;
export const DEFAULT_SEND_BYTES_PER_SEC = 1024 * 1024;
export const PREP_SPEED_KEY = "ugolok:upload:prep-bps";
export const SEND_SPEED_KEY = "ugolok:upload:send-bps";
const MIN_MEASURE_MS = 300;
const MIN_MEASURE_BYTES = 64 * 1024;
const MAX_FRACTION_BEFORE_DONE = 0.99;

function defaultStorage() {
	try {
		return typeof localStorage !== "undefined" ? localStorage : null;
	} catch {
		return null;
	}
}

function readSpeed(storage, key, fallback) {
	try {
		const n = Number(storage?.getItem(key));
		return Number.isFinite(n) && n > 0 ? n : fallback;
	} catch {
		return fallback;
	}
}

function writeSpeed(storage, key, value) {
	try {
		if (Number.isFinite(value) && value > 0) storage?.setItem(key, String(Math.round(value)));
	} catch {
		// приватная вкладка/квота — без памяти о скорости, просто дефолт в следующий раз
	}
}

// sizes — исходные размеры файлов (байты). now/storage — для тестов.
export function createUploadProgressModel(sizes, { now = () => Date.now(), storage = defaultStorage() } = {}) {
	const files = sizes.map((size) => ({ size: Math.max(0, Number(size) || 0), prep: 0, sent: 0, done: false, phase: "pending", prepStart: null, sendStart: null }));
	const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
	const prior = {
		prep: readSpeed(storage, PREP_SPEED_KEY, DEFAULT_PREP_BYTES_PER_SEC),
		send: readSpeed(storage, SEND_SPEED_KEY, DEFAULT_SEND_BYTES_PER_SEC),
	};
	const measured = { prep: null, send: null };
	let fraction = 0;

	function measure(kind, bytes, startedAt) {
		if (startedAt === null) return;
		const ms = now() - startedAt;
		if (ms < MIN_MEASURE_MS || bytes < MIN_MEASURE_BYTES) return;
		measured[kind] = (bytes * 1000) / ms;
	}

	function speed(kind) {
		return measured[kind] ?? prior[kind];
	}

	function computeFraction() {
		const prepBps = speed("prep");
		const sendBps = speed("send");
		let total = 0;
		let done = 0;
		for (const f of files) {
			total += f.size / prepBps + f.size / sendBps;
			done += (f.done ? f.size : f.prep) / prepBps + (f.done ? f.size : f.sent) / sendBps;
		}
		if (total <= 0) return files.every((f) => f.done) ? 1 : 0;
		return done / total;
	}

	function phase() {
		if (files.length > 0 && files.every((f) => f.done)) return "done";
		const active = files.find((f) => !f.done && f.phase !== "pending");
		if (!active) return "preparing";
		if (active.phase === "upload") return "sending";
		if (active.phase === "manifest") return "finishing";
		return "preparing";
	}

	function snapshot() {
		const allDone = files.length > 0 && files.every((f) => f.done);
		const computed = allDone ? 1 : Math.min(MAX_FRACTION_BEFORE_DONE, computeFraction());
		fraction = Math.max(fraction, computed);
		const sentBytes = files.reduce((sum, f) => sum + (f.done ? f.size : f.sent), 0);
		const prepBytes = files.reduce((sum, f) => sum + (f.done ? f.size : f.prep), 0);
		return {
			phase: phase(),
			fraction,
			sentBytes: Math.min(totalBytes, Math.round(sentBytes)),
			prepFraction: totalBytes > 0 ? Math.min(1, prepBytes / totalBytes) : 1,
			totalBytes,
		};
	}

	return {
		// p — событие onProgress из putFileStreaming/putStream:
		// {phase:"encrypt", chunksDone, chunksTotal, bytesDone?} | {phase:"upload", bytesSent, bytesTotal} | {phase:"manifest"}
		update(index, p) {
			const f = files[index];
			if (!f || f.done || !p) return snapshot();
			if (p.phase === "encrypt") {
				if (f.prepStart === null) f.prepStart = now();
				const byChunks = p.chunksTotal ? (p.chunksDone / p.chunksTotal) * f.size : 0;
				f.prep = Math.min(f.size, Math.max(f.prep, Number.isFinite(p.bytesDone) ? p.bytesDone : byChunks));
				// Куски шифруются по одному между PUT. После первого байта в сеть
				// подпись остаётся «Отправка», иначе на каждом куске она бы мигала.
				if (f.sendStart === null) f.phase = "encrypt";
				measure("prep", f.prep, f.prepStart);
				// Скорость подготовки пишем, пока сеть ещё не началась: иначе в замер
				// попадут паузы между кусками и следующая заливка решит, что шифрование медленное.
				if (f.prep >= f.size && f.sendStart === null) writeSpeed(storage, PREP_SPEED_KEY, measured.prep);
			} else if (p.phase === "upload") {
				if (f.sendStart === null) f.sendStart = now();
				f.phase = "upload";
				// Шифротекст чуть больше файла (тег на чанк) — показываем в байтах ФАЙЛА.
				// prep здесь не добиваем до размера файла: зашифрован только уже
				// отправленный кусок, остальное ещё впереди.
				const ratio = p.bytesTotal > 0 ? Math.min(1, p.bytesSent / p.bytesTotal) : 0;
				f.sent = Math.max(f.sent, ratio * f.size);
				measure("send", f.sent, f.sendStart);
			} else if (p.phase === "manifest") {
				f.prep = f.size;
				f.sent = f.size;
				if (f.sendStart !== null) writeSpeed(storage, SEND_SPEED_KEY, measured.send);
				f.phase = "manifest";
			}
			return snapshot();
		},
		done(index) {
			const f = files[index];
			if (f) {
				f.done = true;
				f.prep = f.size;
				f.sent = f.size;
			}
			return snapshot();
		},
		snapshot,
	};
}
