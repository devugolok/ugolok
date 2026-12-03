// Где у MP4/MOV лежит moov (индекс кадров). Без него браузер не знает ни
// длительности, ни где кадры — плеер стоит на 0:00/0:00. Камеры телефонов
// часто пишут moov В КОНЦЕ файла (после mdat): последовательная подкачка с
// начала на медленном канале доходила бы до него через весь файл. Здесь —
// разбор ВЕРХНЕГО уровня боксов по первому чанку: если mdat идёт раньше moov,
// возвращаем смещение, с которого начинается хвост (moov и прочее после mdat),
// — player-session.js заранее подкачивает его.
const MP4_MIMES = new Set(["video/mp4", "video/quicktime", "video/3gpp", "video/3gpp2", "audio/mp4", "audio/x-m4a", "audio/m4a"]);

export function isMp4Family(mime) {
	return typeof mime === "string" && MP4_MIMES.has(mime.toLowerCase().split(";")[0].trim());
}

function readU32(bytes, o) {
	return ((bytes[o] << 24) >>> 0) + (bytes[o + 1] << 16) + (bytes[o + 2] << 8) + bytes[o + 3];
}

function readType(bytes, o) {
	return String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
}

// head — первые байты файла (обычно чанк 0), fileSize — полный размер.
// { moov: "start", offset } — moov до mdat (быстрый старт, ничего делать не нужно);
// { moov: "tail", tailStart } — mdat раньше moov, хвост начинается с tailStart;
// null — не MP4 или заголовков не хватило, чтобы решить.
export function locateMoov(head, fileSize) {
	if (!(head instanceof Uint8Array) || head.length < 8) return null;
	let offset = 0;
	let seenFtyp = false;
	for (let guard = 0; guard < 64; guard++) {
		if (offset + 8 > head.length) return null;
		let size = readU32(head, offset);
		const type = readType(head, offset + 4);
		if (guard === 0 && type !== "ftyp") return null;
		if (type === "ftyp") seenFtyp = true;
		let headerSize = 8;
		if (size === 1) {
			if (offset + 16 > head.length) return null;
			const hi = readU32(head, offset + 8);
			const lo = readU32(head, offset + 12);
			size = hi * 2 ** 32 + lo;
			headerSize = 16;
		} else if (size === 0) {
			size = fileSize - offset; // бокс до конца файла
		}
		if (size < headerSize) return null;
		if (type === "moov") return seenFtyp ? { moov: "start", offset } : null;
		if (type === "mdat") {
			const tailStart = offset + size;
			return tailStart < fileSize ? { moov: "tail", tailStart } : null;
		}
		offset += size;
		if (offset >= fileSize) return null;
	}
	return null;
}
